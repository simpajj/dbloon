//! Shared import source parsing, validation, preview, and progress helpers.
//!
//! CSV/JSON/JSONL files are streamed row by row; preview reads at most
//! `limit + 1` rows so it never loads a whole file into memory.

use std::borrow::Cow;
use std::collections::HashSet;
use std::fmt;
use std::fs::File;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde::de::{self, SeqAccess, Visitor};
use serde_json::{Map, Value};
use tokio::sync::mpsc;
use tokio::task::JoinHandle;

use crate::db::cancel::CancelFlag;
use crate::error::{AppError, ErrorCode};
use crate::models::{
    ColumnMapping, ExportFormat, ImportErrorMode, ImportMode, ImportPreview, ImportProgress,
    ImportRequest,
};

pub const PREVIEW_DEFAULT_LIMIT: u32 = 20;
pub const PREVIEW_MAX_LIMIT: u32 = 100;
pub const ROW_BATCH_SIZE: usize = 500;
const PROGRESS_ROW_INTERVAL: u64 = 500;
const PROGRESS_TIME_INTERVAL: Duration = Duration::from_millis(120);
const READ_BUFFER_CAPACITY: usize = 64 * 1024;
const JSON_STOP_SENTINEL: &str = "__dbloon_import_json_stop__";

/// One source value in a parsed import row. CSV cells are `Text` (quoted empty
/// string = `Text("")`) or `Null` (unquoted empty field); JSON values retain
/// enough type information for driver-specific binding.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ImportValue {
    Null,
    Text(String),
    Bool(bool),
    Integer(String),
    Float(String),
    Json(String),
}

impl ImportValue {
    pub fn as_text(&self) -> Option<Cow<'_, str>> {
        match self {
            Self::Null => None,
            Self::Text(value)
            | Self::Integer(value)
            | Self::Float(value)
            | Self::Json(value) => Some(Cow::Borrowed(value)),
            Self::Bool(value) => Some(Cow::Borrowed(if *value { "true" } else { "false" })),
        }
    }

    pub fn display(&self) -> Option<String> {
        self.as_text().map(Cow::into_owned)
    }

    fn from_json_value(value: Value) -> Self {
        match value {
            Value::Null => Self::Null,
            Value::Bool(value) => Self::Bool(value),
            Value::Number(number) => {
                if number.is_i64() || number.is_u64() {
                    Self::Integer(number.to_string())
                } else {
                    Self::Float(number.to_string())
                }
            }
            Value::String(value) => Self::Text(value),
            other @ (Value::Array(_) | Value::Object(_)) => Self::Json(other.to_string()),
        }
    }
}

/// Parsed source options shared by preview and import.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SourceOptions {
    pub source_path: PathBuf,
    pub format: ExportFormat,
    pub has_header: bool,
    pub delimiter: u8,
}

/// How a mapped target column is found in the source.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SourceSelector {
    Index(usize),
    Key(String),
}

/// Validated import request ready for driver execution.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ImportPlan {
    pub source: SourceOptions,
    pub selectors: Vec<SourceSelector>,
    pub target_columns: Vec<String>,
    pub schema: Option<String>,
    pub table: String,
    pub format: ExportFormat,
    pub mode: ImportMode,
    pub on_error: ImportErrorMode,
}

/// Result of parsing one source row/object, with a stop signal for previews
/// and cancellation.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Flow {
    Continue,
    Stop,
}

pub type ImportProgressCallback = Arc<dyn Fn(ImportProgress) + Send + Sync>;

/// Internal driver result before the manager wraps it in `ImportResult`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ImportDriverOutcome {
    pub rows_imported: u64,
    pub rows_skipped: u64,
    pub rows_processed: u64,
    pub canceled: bool,
    pub used_copy: bool,
}

/// Validates an `ImportRequest` and compiles its column mapping.
pub fn validate_request(request: &ImportRequest) -> Result<ImportPlan, AppError> {
    if request.query_id.trim().is_empty() {
        return Err(AppError::invalid_request("queryId must not be empty."));
    }
    if request.connection_id.trim().is_empty() {
        return Err(AppError::invalid_request(
            "connectionId must not be empty.",
        ));
    }
    if request.table.trim().is_empty() {
        return Err(AppError::invalid_request(
            "Target table must not be empty.",
        ));
    }
    if request
        .schema
        .as_deref()
        .is_some_and(|schema| schema.trim().is_empty())
    {
        return Err(AppError::invalid_request(
            "Target schema must not be empty when provided.",
        ));
    }
    if request.source_path.trim().is_empty() {
        return Err(AppError::invalid_request(
            "Import source path must not be empty.",
        ));
    }
    if request.column_mapping.is_empty() {
        return Err(AppError::invalid_request(
            "columnMapping must include at least one source column.",
        ));
    }

    let source_path = PathBuf::from(request.source_path.trim());
    validate_source_file(&source_path)?;
    let delimiter = if request.format == ExportFormat::Csv {
        parse_delimiter(request.delimiter.as_deref())?
    } else {
        b','
    };

    let mut selectors = Vec::new();
    let mut target_columns = Vec::new();
    let mut target_seen = HashSet::new();
    for mapping in &request.column_mapping {
        validate_mapping(mapping, request.format)?;
        let selector = match request.format {
            ExportFormat::Csv => SourceSelector::Index(mapping.source_index),
            ExportFormat::Json | ExportFormat::Jsonl => {
                SourceSelector::Key(mapping.source_name.clone())
            }
        };
        if let Some(target) = &mapping.target_column {
            if target.trim().is_empty() {
                return Err(AppError::invalid_request(format!(
                    "Target column for source '{}' must not be empty; omit it (null) to skip the field.",
                    mapping.source_name
                )));
            }
            if !target_seen.insert(target.clone()) {
                return Err(AppError::invalid_request(format!(
                    "Target column '{target}' is mapped more than once."
                )));
            }
            selectors.push(selector);
            target_columns.push(target.clone());
        }
    }
    if target_columns.is_empty() {
        return Err(AppError::invalid_request(
            "columnMapping must map at least one source column to a target column.",
        ));
    }

    Ok(ImportPlan {
        source: SourceOptions {
            source_path,
            format: request.format,
            has_header: request.has_header,
            delimiter,
        },
        selectors,
        target_columns,
        schema: request.schema.clone(),
        table: request.table.clone(),
        format: request.format,
        mode: request.mode,
        on_error: request.on_error,
    })
}

fn validate_mapping(mapping: &ColumnMapping, format: ExportFormat) -> Result<(), AppError> {
    if matches!(format, ExportFormat::Json | ExportFormat::Jsonl)
        && mapping.source_name.trim().is_empty()
    {
        return Err(AppError::invalid_request(
            "JSON/JSONL columnMapping entries require a non-empty sourceName key.",
        ));
    }
    Ok(())
}

pub fn parse_delimiter(delimiter: Option<&str>) -> Result<u8, AppError> {
    let Some(raw) = delimiter else {
        return Ok(b',');
    };
    if raw.is_empty() {
        return Ok(b',');
    }
    if raw == "\\t" || raw == "\t" {
        return Ok(b'\t');
    }
    let mut chars = raw.chars();
    let Some(character) = chars.next() else {
        return Ok(b',');
    };
    if chars.next().is_some() {
        return Err(AppError::invalid_request(
            "CSV delimiter must be a single character (use \\t for tab).",
        ));
    }
    if !character.is_ascii() {
        return Err(AppError::invalid_request(
            "CSV delimiter must be a single ASCII character.",
        ));
    }
    if matches!(character, '\n' | '\r' | '"') {
        return Err(AppError::invalid_request(
            "CSV delimiter cannot be a newline or double quote.",
        ));
    }
    Ok(character as u8)
}

pub fn validate_source_file(path: &Path) -> Result<(), AppError> {
    let metadata = std::fs::metadata(path).map_err(|error| {
        AppError::storage_failed(format!(
            "Could not open import file '{}': {error}",
            path.display()
        ))
    })?;
    if !metadata.is_file() {
        return Err(AppError::invalid_request(format!(
            "Import source '{}' is not a regular file.",
            path.display()
        )));
    }
    Ok(())
}

pub fn source_io_error(path: &Path, error: std::io::Error) -> AppError {
    AppError::storage_failed(format!(
        "Could not read import file '{}': {error}",
        path.display()
    ))
}

pub fn parse_error(path: &Path, message: impl Into<String>) -> AppError {
    AppError::new(
        ErrorCode::QueryFailed,
        format!("Could not parse import file '{}': {}", path.display(), message.into()),
    )
}

pub fn with_row_context(mut error: AppError, row_number: u64) -> AppError {
    error.message = format!("Import failed at row {row_number}: {}", error.message);
    error
}

/// Streams the first `limit + 1` source rows and returns detected columns plus
/// at most `limit` sample rows.
pub fn preview_file_blocking(
    source_path: &Path,
    format: ExportFormat,
    has_header: bool,
    delimiter: Option<&str>,
    limit: Option<u32>,
) -> Result<ImportPreview, AppError> {
    let limit = match limit {
        None => PREVIEW_DEFAULT_LIMIT as usize,
        Some(0) => {
            return Err(AppError::invalid_request(
                "Preview limit must be at least 1.",
            ))
        }
        Some(value) => value.min(PREVIEW_MAX_LIMIT) as usize,
    };
    if source_path.as_os_str().is_empty() {
        return Err(AppError::invalid_request(
            "Import source path must not be empty.",
        ));
    }
    validate_source_file(source_path)?;
    let delimiter = if format == ExportFormat::Csv {
        parse_delimiter(delimiter)?
    } else {
        b','
    };
    let source = SourceOptions {
        source_path: source_path.to_path_buf(),
        format,
        has_header,
        delimiter,
    };
    match format {
        ExportFormat::Csv => preview_csv(&source, limit),
        ExportFormat::Json => preview_json_array(&source, limit),
        ExportFormat::Jsonl => preview_jsonl(&source, limit),
    }
}

pub async fn preview_file(
    source_path: String,
    format: ExportFormat,
    has_header: bool,
    delimiter: Option<String>,
    limit: Option<u32>,
) -> Result<ImportPreview, AppError> {
    tokio::task::spawn_blocking(move || {
        let path = PathBuf::from(source_path);
        preview_file_blocking(&path, format, has_header, delimiter.as_deref(), limit)
    })
    .await
    .map_err(|error| AppError::internal(format!("Import preview task failed: {error}")))?
}

fn preview_csv(source: &SourceOptions, limit: usize) -> Result<ImportPreview, AppError> {
    let mut csv = CsvReader::open(&source.source_path, source.delimiter)?;
    let mut columns: Vec<String> = Vec::new();
    if source.has_header {
        if let Some(header) = csv.next_record()? {
            columns = header
                .into_iter()
                .enumerate()
                .map(|(index, field)| {
                    if field.text.is_empty() {
                        format!("column_{}", index + 1)
                    } else {
                        field.text
                    }
                })
                .collect();
        }
    }

    let mut records: Vec<Vec<CsvField>> = Vec::new();
    let mut truncated = false;
    while let Some(record) = csv.next_record()? {
        if !source.has_header && columns.is_empty() {
            columns = (0..record.len())
                .map(|index| format!("column_{}", index + 1))
                .collect();
        }
        if records.len() >= limit {
            truncated = true;
            break;
        }
        records.push(record);
    }

    let max_width = records.iter().map(Vec::len).max().unwrap_or(0);
    if columns.len() < max_width {
        for index in columns.len()..max_width {
            columns.push(format!("column_{}", index + 1));
        }
    }

    let rows = records
        .into_iter()
        .map(|record| {
            (0..columns.len())
                .map(|index| match record.get(index) {
                    Some(field) if field.quoted || !field.text.is_empty() => {
                        Some(field.text.clone())
                    }
                    _ => None,
                })
                .collect()
        })
        .collect();

    Ok(ImportPreview {
        columns,
        rows,
        truncated,
    })
}

fn preview_json_array(source: &SourceOptions, limit: usize) -> Result<ImportPreview, AppError> {
    let mut sampled: Vec<Map<String, Value>> = Vec::new();
    for_each_json_array_object(&source.source_path, |object| {
        sampled.push(object);
        if sampled.len() > limit {
            Ok(Flow::Stop)
        } else {
            Ok(Flow::Continue)
        }
    })?;
    let truncated = sampled.len() > limit;
    sampled.truncate(limit);
    Ok(build_json_preview(sampled, truncated))
}

fn preview_jsonl(source: &SourceOptions, limit: usize) -> Result<ImportPreview, AppError> {
    let mut sampled: Vec<Map<String, Value>> = Vec::new();
    let mut truncated = false;
    let mut reader = open_text_reader(&source.source_path)?;
    let mut line = String::new();
    let mut line_number = 0u64;
    loop {
        line.clear();
        let bytes = reader
            .read_line(&mut line)
            .map_err(|error| source_io_error(&source.source_path, error))?;
        if bytes == 0 {
            break;
        }
        line_number += 1;
        let trimmed = strip_bom_and_trim(&line, line_number == 1);
        if trimmed.is_empty() {
            continue;
        }
        let object = parse_jsonl_object(&source.source_path, line_number, trimmed)?;
        if sampled.len() >= limit {
            truncated = true;
            break;
        }
        sampled.push(object);
    }
    Ok(build_json_preview(sampled, truncated))
}

fn build_json_preview(rows: Vec<Map<String, Value>>, truncated: bool) -> ImportPreview {
    let mut columns: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    for row in &rows {
        for key in row.keys() {
            if seen.insert(key.clone()) {
                columns.push(key.clone());
            }
        }
    }
    let preview_rows = rows
        .into_iter()
        .map(|row| {
            columns
                .iter()
                .map(|column| {
                    row.get(column).and_then(|value| match value {
                        Value::Null => None,
                        Value::String(text) => Some(text.clone()),
                        Value::Bool(value) => Some(value.to_string()),
                        Value::Number(number) => Some(number.to_string()),
                        Value::Array(_) | Value::Object(_) => Some(value.to_string()),
                    })
                })
                .collect()
        })
        .collect();
    ImportPreview {
        columns,
        rows: preview_rows,
        truncated,
    }
}

fn open_text_reader(path: &Path) -> Result<BufReader<File>, AppError> {
    let file = File::open(path).map_err(|error| source_io_error(path, error))?;
    let mut reader = BufReader::with_capacity(READ_BUFFER_CAPACITY, file);
    {
        let buffer = reader
            .fill_buf()
            .map_err(|error| source_io_error(path, error))?;
        if buffer.len() >= 3 && buffer[..3] == [0xEF, 0xBB, 0xBF] {
            reader.consume(3);
        }
    }
    Ok(reader)
}

fn strip_bom_and_trim(line: &str, first_line: bool) -> &str {
    let line = if first_line {
        line.strip_prefix('\u{feff}').unwrap_or(line)
    } else {
        line
    };
    line.trim()
}

fn parse_jsonl_object(
    path: &Path,
    line_number: u64,
    raw: &str,
) -> Result<Map<String, Value>, AppError> {
    let value: Value = serde_json::from_str(raw)
        .map_err(|error| parse_error(path, format!("JSONL line {line_number}: {error}")))?;
    match value {
        Value::Object(object) => Ok(object),
        _ => Err(parse_error(
            path,
            format!("JSONL line {line_number} is not a JSON object."),
        )),
    }
}

/// Streams mapped rows from the source, invoking `on_row` with target-column
/// values in mapping order. Returns `Ok(())` when the file ends or the
/// callback returns `Flow::Stop`.
pub fn stream_mapped_rows(
    source: &SourceOptions,
    selectors: &[SourceSelector],
    on_row: &mut dyn FnMut(Vec<ImportValue>) -> Result<Flow, AppError>,
) -> Result<(), AppError> {
    validate_source_file(&source.source_path)?;
    match source.format {
        ExportFormat::Csv => stream_csv(source, selectors, on_row),
        ExportFormat::Json => stream_json_array(source, selectors, on_row),
        ExportFormat::Jsonl => stream_jsonl(source, selectors, on_row),
    }
}

fn stream_csv(
    source: &SourceOptions,
    selectors: &[SourceSelector],
    on_row: &mut dyn FnMut(Vec<ImportValue>) -> Result<Flow, AppError>,
) -> Result<(), AppError> {
    let mut csv = CsvReader::open(&source.source_path, source.delimiter)?;
    if source.has_header {
        let _ = csv.next_record()?;
    }
    while let Some(record) = csv.next_record()? {
        let mut mapped = Vec::with_capacity(selectors.len());
        for selector in selectors {
            let value = match selector {
                SourceSelector::Index(index) => record
                    .get(*index)
                    .map(|field| {
                        if field.quoted || !field.text.is_empty() {
                            ImportValue::Text(field.text.clone())
                        } else {
                            ImportValue::Null
                        }
                    })
                    .unwrap_or(ImportValue::Null),
                SourceSelector::Key(_) => ImportValue::Null,
            };
            mapped.push(value);
        }
        if matches!(on_row(mapped)?, Flow::Stop) {
            return Ok(());
        }
    }
    Ok(())
}

fn stream_json_array(
    source: &SourceOptions,
    selectors: &[SourceSelector],
    on_row: &mut dyn FnMut(Vec<ImportValue>) -> Result<Flow, AppError>,
) -> Result<(), AppError> {
    for_each_json_array_object(&source.source_path, |object| {
        let mapped = map_json_object(&object, selectors);
        on_row(mapped)
    })
}

fn stream_jsonl(
    source: &SourceOptions,
    selectors: &[SourceSelector],
    on_row: &mut dyn FnMut(Vec<ImportValue>) -> Result<Flow, AppError>,
) -> Result<(), AppError> {
    let mut reader = open_text_reader(&source.source_path)?;
    let mut line = String::new();
    let mut line_number = 0u64;
    loop {
        line.clear();
        let bytes = reader
            .read_line(&mut line)
            .map_err(|error| source_io_error(&source.source_path, error))?;
        if bytes == 0 {
            return Ok(());
        }
        line_number += 1;
        let trimmed = strip_bom_and_trim(&line, line_number == 1);
        if trimmed.is_empty() {
            continue;
        }
        let object = parse_jsonl_object(&source.source_path, line_number, trimmed)?;
        let mapped = map_json_object(&object, selectors);
        if matches!(on_row(mapped)?, Flow::Stop) {
            return Ok(());
        }
    }
}

fn map_json_object(object: &Map<String, Value>, selectors: &[SourceSelector]) -> Vec<ImportValue> {
    selectors
        .iter()
        .map(|selector| match selector {
            SourceSelector::Key(key) => object
                .get(key)
                .map(|value| ImportValue::from_json_value(value.clone()))
                .unwrap_or(ImportValue::Null),
            SourceSelector::Index(_) => ImportValue::Null,
        })
        .collect()
}

struct JsonArrayVisitor<'a, F> {
    on_object: &'a mut F,
    row_number: u64,
    stop_requested: bool,
    error: Option<AppError>,
}

impl<'de, F> Visitor<'de> for &mut JsonArrayVisitor<'_, F>
where
    F: FnMut(Map<String, Value>) -> Result<Flow, AppError>,
{
    type Value = ();

    fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("a JSON array of objects")
    }

    fn visit_seq<A>(self, mut seq: A) -> Result<Self::Value, A::Error>
    where
        A: SeqAccess<'de>,
    {
        loop {
            let Some(value) = seq.next_element::<Value>()? else {
                return Ok(());
            };
            self.row_number += 1;
            let object = match value {
                Value::Object(object) => object,
                _ => {
                    self.error = Some(AppError::new(
                        ErrorCode::QueryFailed,
                        format!("JSON row {} is not an object.", self.row_number),
                    ));
                    return Err(de::Error::custom(JSON_STOP_SENTINEL));
                }
            };
            match (self.on_object)(object) {
                Ok(Flow::Continue) => {}
                Ok(Flow::Stop) => {
                    self.stop_requested = true;
                    return Err(de::Error::custom(JSON_STOP_SENTINEL));
                }
                Err(error) => {
                    self.error = Some(error);
                    return Err(de::Error::custom(JSON_STOP_SENTINEL));
                }
            }
        }
    }
}

/// Streams top-level JSON array objects one at a time through serde_json's
/// pull parser. Stops early when the callback returns `Flow::Stop`.
fn for_each_json_array_object<F>(path: &Path, mut on_object: F) -> Result<(), AppError>
where
    F: FnMut(Map<String, Value>) -> Result<Flow, AppError>,
{
    let reader = open_text_reader(path)?;
    let mut deserializer = serde_json::Deserializer::from_reader(reader);
    let mut visitor = JsonArrayVisitor {
        on_object: &mut on_object,
        row_number: 0,
        stop_requested: false,
        error: None,
    };
    let result = de::Deserializer::deserialize_seq(&mut deserializer, &mut visitor);
    if let Some(error) = visitor.error {
        return Err(error);
    }
    if visitor.stop_requested {
        return Ok(());
    }
    match result {
        Ok(()) => deserializer
            .end()
            .map_err(|error| parse_error(path, format!("Invalid JSON: {error}"))),
        Err(error) => Err(parse_error(path, format!("Invalid JSON: {error}"))),
    }
}

#[derive(Debug, Clone)]
struct CsvField {
    text: String,
    quoted: bool,
}

struct CsvState {
    path: PathBuf,
    delimiter: u8,
    field: Vec<u8>,
    fields: Vec<CsvField>,
    field_quoted: bool,
    in_quotes: bool,
    after_quote: bool,
    at_field_start: bool,
    record_started: bool,
    skip_lf: bool,
    eof: bool,
    next_row_number: u64,
}

struct CsvReader<R: BufRead> {
    reader: R,
    state: CsvState,
}

impl CsvReader<BufReader<File>> {
    fn open(path: &Path, delimiter: u8) -> Result<Self, AppError> {
        let file = File::open(path).map_err(|error| source_io_error(path, error))?;
        let mut reader = BufReader::with_capacity(READ_BUFFER_CAPACITY, file);
        {
            let buffer = reader
                .fill_buf()
                .map_err(|error| source_io_error(path, error))?;
            if buffer.len() >= 3 && buffer[..3] == [0xEF, 0xBB, 0xBF] {
                reader.consume(3);
            }
        }
        Ok(Self {
            reader,
            state: CsvState {
                path: path.to_path_buf(),
                delimiter,
                field: Vec::new(),
                fields: Vec::new(),
                field_quoted: false,
                in_quotes: false,
                after_quote: false,
                at_field_start: true,
                record_started: false,
                skip_lf: false,
                eof: false,
                next_row_number: 1,
            },
        })
    }
}

impl<R: BufRead> CsvReader<R> {
    fn next_record(&mut self) -> Result<Option<Vec<CsvField>>, AppError> {
        let Self { reader, state } = self;
        loop {
            if state.eof {
                return state.finish_eof();
            }
            let mut consumed = 0usize;
            let mut completed = false;
            let mut hit_eof = false;
            {
                let buffer = reader
                    .fill_buf()
                    .map_err(|error| source_io_error(&state.path, error))?;
                if buffer.is_empty() {
                    hit_eof = true;
                } else {
                    for (index, &byte) in buffer.iter().enumerate() {
                        consumed = index + 1;
                        if state.process_byte(byte)? {
                            completed = true;
                            break;
                        }
                    }
                }
            }
            if consumed > 0 {
                reader.consume(consumed);
            }
            if hit_eof {
                state.eof = true;
                continue;
            }
            if completed {
                return Ok(Some(state.take_record()));
            }
        }
    }
}

impl CsvState {
    /// Processes one byte; returns `true` when a record is complete.
    fn process_byte(&mut self, byte: u8) -> Result<bool, AppError> {
        if self.skip_lf {
            self.skip_lf = false;
            if byte == b'\n' {
                return Ok(false);
            }
        }
        if self.in_quotes {
            if self.after_quote {
                match byte {
                    b'"' => {
                        self.field.push(b'"');
                        self.after_quote = false;
                        return Ok(false);
                    }
                    _ if byte == self.delimiter => {
                        self.finish_field()?;
                        self.in_quotes = false;
                        self.after_quote = false;
                        return Ok(false);
                    }
                    b'\n' => {
                        self.finish_field()?;
                        self.in_quotes = false;
                        self.after_quote = false;
                        return Ok(true);
                    }
                    b'\r' => {
                        self.finish_field()?;
                        self.in_quotes = false;
                        self.after_quote = false;
                        self.skip_lf = true;
                        return Ok(true);
                    }
                    _ => {
                        return Err(parse_error(
                            &self.path,
                            format!(
                                "unexpected character after closing quote in CSV row {}.",
                                self.next_row_number
                            ),
                        ));
                    }
                }
            }
            if byte == b'"' {
                self.after_quote = true;
            } else {
                self.field.push(byte);
            }
            return Ok(false);
        }

        if self.at_field_start {
            if byte == b'"' {
                self.field_quoted = true;
                self.in_quotes = true;
                self.at_field_start = false;
                self.record_started = true;
                return Ok(false);
            }
            self.at_field_start = false;
        }

        if byte == self.delimiter {
            self.finish_field()?;
            self.record_started = true;
            return Ok(false);
        }
        if byte == b'\n' {
            if !self.record_started {
                self.reset_blank_record();
                return Ok(false);
            }
            self.finish_field()?;
            return Ok(true);
        }
        if byte == b'\r' {
            self.skip_lf = true;
            if !self.record_started {
                self.reset_blank_record();
                return Ok(false);
            }
            self.finish_field()?;
            return Ok(true);
        }
        self.field.push(byte);
        self.record_started = true;
        Ok(false)
    }

    fn reset_blank_record(&mut self) {
        self.field.clear();
        self.field_quoted = false;
        self.at_field_start = true;
        self.record_started = false;
    }

    fn finish_field(&mut self) -> Result<(), AppError> {
        let text = String::from_utf8(std::mem::take(&mut self.field)).map_err(|_| {
            parse_error(
                &self.path,
                format!(
                    "invalid UTF-8 in CSV row {}.",
                    self.next_row_number
                ),
            )
        })?;
        let quoted = self.field_quoted;
        self.field_quoted = false;
        self.fields.push(CsvField { text, quoted });
        self.at_field_start = true;
        Ok(())
    }

    fn take_record(&mut self) -> Vec<CsvField> {
        let fields = std::mem::take(&mut self.fields);
        self.field.clear();
        self.field_quoted = false;
        self.in_quotes = false;
        self.after_quote = false;
        self.at_field_start = true;
        self.record_started = false;
        self.next_row_number += 1;
        fields
    }

    fn finish_eof(&mut self) -> Result<Option<Vec<CsvField>>, AppError> {
        if self.in_quotes {
            if !self.after_quote {
                return Err(parse_error(
                    &self.path,
                    format!(
                        "unterminated quoted field in CSV row {}.",
                        self.next_row_number
                    ),
                ));
            }
            self.in_quotes = false;
            self.after_quote = false;
        }
        if !self.record_started && self.fields.is_empty() && self.field.is_empty() {
            return Ok(None);
        }
        self.finish_field()?;
        Ok(Some(self.take_record()))
    }
}

/// Encodes one mapped row as a PostgreSQL `COPY ... FROM STDIN WITH (FORMAT csv)`
/// line. `NULL` is an unquoted empty field; every non-NULL value is quoted so
/// empty strings, delimiters, quotes, and newlines round-trip exactly.
pub fn encode_copy_csv_row(row: &[ImportValue], out: &mut Vec<u8>) {
    for (index, value) in row.iter().enumerate() {
        if index > 0 {
            out.push(b',');
        }
        let Some(text) = value.as_text() else {
            continue;
        };
        out.push(b'"');
        for byte in text.as_bytes() {
            if *byte == b'"' {
                out.extend_from_slice(b"\"\"");
            } else {
                out.push(*byte);
            }
        }
        out.push(b'"');
    }
    out.push(b'\n');
}

pub type ImportBatch = Result<Vec<Vec<ImportValue>>, AppError>;
pub type ImportBatchReceiver = mpsc::Receiver<ImportBatch>;

/// Batches mapped rows on a blocking worker for async PostgreSQL imports.
pub fn spawn_row_batches(
    source: SourceOptions,
    selectors: Vec<SourceSelector>,
    cancel_requested: CancelFlag,
) -> (ImportBatchReceiver, JoinHandle<()>) {
    let (sender, receiver) = mpsc::channel::<Result<Vec<Vec<ImportValue>>, AppError>>(4);
    let handle = tokio::task::spawn_blocking(move || {
        let mut batch: Vec<Vec<ImportValue>> = Vec::with_capacity(ROW_BATCH_SIZE);
        let mut send_failed = false;
        let result = stream_mapped_rows(&source, &selectors, &mut |row| {
            if cancel_requested.load(Ordering::SeqCst) {
                return Ok(Flow::Stop);
            }
            batch.push(row);
            if batch.len() >= ROW_BATCH_SIZE {
                let ready = std::mem::take(&mut batch);
                if sender.blocking_send(Ok(ready)).is_err() {
                    send_failed = true;
                    return Ok(Flow::Stop);
                }
            }
            Ok(Flow::Continue)
        });
        match result {
            Ok(()) => {
                if !send_failed
                    && !batch.is_empty()
                    && !cancel_requested.load(Ordering::SeqCst)
                {
                    let _ = sender.blocking_send(Ok(batch));
                }
            }
            Err(error) => {
                let _ = sender.blocking_send(Err(error));
            }
        }
    });
    (receiver, handle)
}

/// Emits throttled `ImportProgress` events based on row count and elapsed time.
pub struct ImportProgressEmitter {
    query_id: String,
    started: Instant,
    last_emitted_at: Instant,
    last_emitted_rows: u64,
    callback: Option<ImportProgressCallback>,
}

impl ImportProgressEmitter {
    pub fn new(query_id: String, callback: Option<ImportProgressCallback>) -> Self {
        let now = Instant::now();
        Self {
            query_id,
            started: now,
            last_emitted_at: now,
            last_emitted_rows: 0,
            callback,
        }
    }

    pub fn maybe_emit(&mut self, rows_processed: u64) {
        let Some(_) = self.callback else {
            return;
        };
        if rows_processed == self.last_emitted_rows {
            return;
        }
        if rows_processed.saturating_sub(self.last_emitted_rows) < PROGRESS_ROW_INTERVAL
            && self.last_emitted_at.elapsed() < PROGRESS_TIME_INTERVAL
        {
            return;
        }
        self.emit(rows_processed);
    }

    pub fn emit_final(&mut self, rows_processed: u64) {
        if self.callback.is_none() {
            return;
        }
        if rows_processed == self.last_emitted_rows {
            return;
        }
        self.emit(rows_processed);
    }

    fn emit(&mut self, rows_processed: u64) {
        let Some(callback) = &self.callback else {
            return;
        };
        let now = Instant::now();
        self.last_emitted_at = now;
        self.last_emitted_rows = rows_processed;
        let elapsed_ms = u64::try_from(self.started.elapsed().as_millis()).unwrap_or(u64::MAX);
        callback(ImportProgress {
            query_id: self.query_id.clone(),
            rows_processed,
            elapsed_ms,
        });
    }
}

/// Convenience helper used by tests/callers that want to run a blocking
/// preview without a Tokio runtime.
pub fn preview_file_sync(
    source_path: &Path,
    format: ExportFormat,
    has_header: bool,
    delimiter: Option<&str>,
    limit: Option<u32>,
) -> Result<ImportPreview, AppError> {
    preview_file_blocking(source_path, format, has_header, delimiter, limit)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write_file(dir: &tempfile::TempDir, name: &str, content: &str) -> PathBuf {
        let path = dir.path().join(name);
        std::fs::write(&path, content).expect("write fixture");
        path
    }

    #[test]
    fn parses_csv_quoted_commas_newlines_and_null_vs_empty() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = write_file(
            &dir,
            "items.csv",
            "id,name,note\r\n1,\"hello, world\",\"line1\nline2\"\r\n2,\"\",\r\n",
        );
        let source = SourceOptions {
            source_path: path.clone(),
            format: ExportFormat::Csv,
            has_header: true,
            delimiter: b',',
        };
        let selectors = vec![
            SourceSelector::Index(0),
            SourceSelector::Index(1),
            SourceSelector::Index(2),
        ];
        let mut rows = Vec::new();
        stream_mapped_rows(&source, &selectors, &mut |row| {
            rows.push(row);
            Ok(Flow::Continue)
        })
        .expect("stream csv");
        assert_eq!(
            rows,
            vec![
                vec![
                    ImportValue::Text("1".to_owned()),
                    ImportValue::Text("hello, world".to_owned()),
                    ImportValue::Text("line1\nline2".to_owned()),
                ],
                vec![
                    ImportValue::Text("2".to_owned()),
                    ImportValue::Text(String::new()),
                    ImportValue::Null,
                ],
            ]
        );
    }

    #[test]
    fn preview_csv_detects_columns_and_truncation() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = write_file(&dir, "items.csv", "id,name\n1,Alice\n2,Bob\n3,Cara\n");
        let preview = preview_file_sync(&path, ExportFormat::Csv, true, None, Some(2))
            .expect("preview");
        assert_eq!(preview.columns, vec!["id", "name"]);
        assert_eq!(preview.rows.len(), 2);
        assert!(preview.truncated);
        assert_eq!(preview.rows[0], vec![Some("1".to_owned()), Some("Alice".to_owned())]);
    }

    #[test]
    fn preview_and_stream_json_array_and_jsonl() {
        let dir = tempfile::tempdir().expect("tempdir");
        let json_path = write_file(
            &dir,
            "rows.json",
            r#"[{"id":1,"name":"A","meta":{"x":true}},{"id":2,"name":"B","meta":null}]"#,
        );
        let preview = preview_file_sync(&json_path, ExportFormat::Json, false, None, Some(20))
            .expect("preview json");
        assert_eq!(preview.columns, vec!["id", "meta", "name"]);
        assert_eq!(preview.rows.len(), 2);
        assert!(!preview.truncated);

        let source = SourceOptions {
            source_path: json_path,
            format: ExportFormat::Json,
            has_header: false,
            delimiter: b',',
        };
        let selectors = vec![
            SourceSelector::Key("id".to_owned()),
            SourceSelector::Key("name".to_owned()),
        ];
        let mut rows = Vec::new();
        stream_mapped_rows(&source, &selectors, &mut |row| {
            rows.push(row);
            Ok(Flow::Continue)
        })
        .expect("stream json");
        assert_eq!(
            rows,
            vec![
                vec![
                    ImportValue::Integer("1".to_owned()),
                    ImportValue::Text("A".to_owned())
                ],
                vec![
                    ImportValue::Integer("2".to_owned()),
                    ImportValue::Text("B".to_owned())
                ],
            ]
        );

        let jsonl_path = write_file(
            &dir,
            "rows.jsonl",
            "{\"id\":1,\"name\":\"A\"}\n\n{\"id\":2,\"name\":\"B\"}\n",
        );
        let preview = preview_file_sync(&jsonl_path, ExportFormat::Jsonl, false, None, Some(1))
            .expect("preview jsonl");
        assert_eq!(preview.columns, vec!["id", "name"]);
        assert_eq!(preview.rows.len(), 1);
        assert!(preview.truncated);
    }

    #[test]
    fn encodes_copy_csv_rows_with_nulls_and_quotes() {
        let row = vec![
            ImportValue::Text("a,b".to_owned()),
            ImportValue::Null,
            ImportValue::Text("say \"hi\"\n".to_owned()),
            ImportValue::Text(String::new()),
            ImportValue::Bool(true),
        ];
        let mut out = Vec::new();
        encode_copy_csv_row(&row, &mut out);
        assert_eq!(
            String::from_utf8(out).expect("utf8"),
            "\"a,b\",,\"say \"\"hi\"\"\n\",\"\",\"true\"\n"
        );
    }

    #[test]
    fn strips_bom_and_supports_tab_delimiters() {
        let dir = tempfile::tempdir().expect("tempdir");
        let csv_path = write_file(&dir, "tabs.csv", "\u{feff}id\tname\n1\tAda\n");
        let preview = preview_file_sync(&csv_path, ExportFormat::Csv, true, Some("\\t"), Some(20))
            .expect("preview tabs");
        assert_eq!(preview.columns, vec!["id", "name"]);
        assert_eq!(
            preview.rows,
            vec![vec![Some("1".to_owned()), Some("Ada".to_owned())]]
        );

        let json_path = write_file(&dir, "bom.json", "\u{feff}[{\"id\":1}]");
        let preview = preview_file_sync(&json_path, ExportFormat::Json, false, None, None)
            .expect("preview json bom");
        assert_eq!(preview.columns, vec!["id"]);
        assert_eq!(preview.rows.len(), 1);
    }

    #[test]
    fn preview_rejects_malformed_json_and_missing_file() {
        let dir = tempfile::tempdir().expect("tempdir");
        let bad = write_file(&dir, "bad.json", "[{\"id\": 1,}]");
        let error = preview_file_sync(&bad, ExportFormat::Json, false, None, None)
            .expect_err("invalid json");
        assert_eq!(error.code, ErrorCode::QueryFailed);
        let missing = dir.path().join("missing.csv");
        let error = preview_file_sync(&missing, ExportFormat::Csv, true, None, None)
            .expect_err("missing file");
        assert_eq!(error.code, ErrorCode::StorageFailed);
    }
}
