//! Shared streaming export formatting and temporary-file helpers.
//!
//! The formatter appends at most one row to a caller-provided byte buffer;
//! drivers write that buffer to a buffered file sink immediately, so an export
//! never holds the full result set in memory.

use std::io::Write as IoWrite;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use crate::error::{AppError, ErrorCode};
use crate::models::{CellValue, ExportFormat};

/// Result of one streaming export pass performed by a driver.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ExportOutcome {
    pub canceled: bool,
    pub rows_exported: u64,
    pub bytes_written: u64,
    pub connection_healthy: bool,
}

pub fn export_io_error(path: &Path, error: std::io::Error) -> AppError {
    AppError::storage_failed(format!(
        "Could not write export file '{}': {error}",
        path.display()
    ))
}

static TEMP_COUNTER: AtomicU64 = AtomicU64::new(0);

/// Creates a temporary path in the destination's directory so the final
/// rename is atomic and on the same filesystem.
pub fn temporary_export_path(destination: &Path) -> Result<PathBuf, AppError> {
    let file_name = destination
        .file_name()
        .and_then(|name| name.to_str())
        .filter(|name| !name.trim().is_empty())
        .ok_or_else(|| {
            AppError::invalid_request("Export destination must include a file name.")
        })?;
    let parent = destination
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    let counter = TEMP_COUNTER.fetch_add(1, Ordering::Relaxed);
    Ok(parent.join(format!(
        ".{file_name}.dbloon-export-{}-{counter}.tmp",
        std::process::id()
    )))
}

/// Removes the temporary export file on every exit path until `publish`
/// succeeds and renames it to the destination.
pub struct TempExportGuard {
    path: PathBuf,
    published: bool,
}

impl TempExportGuard {
    pub fn new(path: PathBuf) -> Self {
        Self {
            path,
            published: false,
        }
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn publish(mut self, destination: &Path) -> Result<(), AppError> {
        std::fs::rename(&self.path, destination).map_err(|error| {
            AppError::storage_failed(format!(
                "Could not finalize export file '{}': {error}",
                destination.display()
            ))
        })?;
        self.published = true;
        Ok(())
    }
}

impl Drop for TempExportGuard {
    fn drop(&mut self) {
        if !self.published {
            let _ = std::fs::remove_file(&self.path);
        }
    }
}

/// Incremental CSV / JSON / JSONL encoder.
pub struct ExportFormatter {
    format: ExportFormat,
    columns: Vec<String>,
    rows_written: u64,
    started: bool,
    finished: bool,
    json_first_row: bool,
}

impl ExportFormatter {
    pub fn new(format: ExportFormat, columns: Vec<String>) -> Self {
        Self {
            format,
            columns,
            rows_written: 0,
            started: false,
            finished: false,
            json_first_row: true,
        }
    }

    pub fn rows_written(&self) -> u64 {
        self.rows_written
    }

    /// Writes the format preamble (CSV header, JSON opening bracket).
    pub fn begin(&mut self, out: &mut Vec<u8>) {
        if self.started {
            return;
        }
        self.started = true;
        match self.format {
            ExportFormat::Csv => {
                if !self.columns.is_empty() {
                    for (index, column) in self.columns.iter().enumerate() {
                        if index > 0 {
                            out.push(b',');
                        }
                        write_csv_text(out, column);
                    }
                    out.push(b'\n');
                }
            }
            ExportFormat::Json => out.push(b'['),
            ExportFormat::Jsonl => {}
        }
    }

    /// Appends one encoded row to `out`. `out` is cleared by the caller.
    pub fn write_row(&mut self, row: &[CellValue], out: &mut Vec<u8>) -> Result<(), AppError> {
        if row.len() != self.columns.len() {
            return Err(AppError::new(
                ErrorCode::QueryFailed,
                format!(
                    "Export row has {} values but {} columns were expected.",
                    row.len(),
                    self.columns.len()
                ),
            ));
        }
        if !self.started {
            self.begin(out);
        }
        match self.format {
            ExportFormat::Csv => {
                for (index, cell) in row.iter().enumerate() {
                    if index > 0 {
                        out.push(b',');
                    }
                    write_csv_cell(out, cell);
                }
                out.push(b'\n');
            }
            ExportFormat::Json => {
                if !self.json_first_row {
                    out.push(b',');
                }
                self.json_first_row = false;
                write_json_object(out, &self.columns, row);
            }
            ExportFormat::Jsonl => {
                write_json_object(out, &self.columns, row);
                out.push(b'\n');
            }
        }
        self.rows_written += 1;
        Ok(())
    }

    /// Writes the format trailer (JSON closing bracket and newline).
    pub fn finish(&mut self, out: &mut Vec<u8>) {
        if self.finished {
            return;
        }
        if !self.started {
            self.begin(out);
        }
        self.finished = true;
        if matches!(self.format, ExportFormat::Json) {
            out.push(b']');
            out.push(b'\n');
        }
    }
}

fn write_csv_cell(out: &mut Vec<u8>, cell: &CellValue) {
    match cell {
        CellValue::Null => {}
        CellValue::Bool(value) => {
            out.extend_from_slice(if *value { b"true" } else { b"false" });
        }
        CellValue::I64(value) => out.extend_from_slice(value.as_bytes()),
        CellValue::F64(value) => {
            let _ = write!(out, "{value}");
        }
        CellValue::Text(value) | CellValue::Json(value) | CellValue::Bytes(value) => {
            write_csv_text(out, value);
        }
    }
}

fn write_csv_text(out: &mut Vec<u8>, value: &str) {
    // Quote empty strings so CSV distinguishes them from NULL (empty unquoted).
    if value.is_empty() {
        out.extend_from_slice(b"\"\"");
        return;
    }
    let needs_quotes = value
        .bytes()
        .any(|byte| matches!(byte, b',' | b'"' | b'\n' | b'\r'));
    if !needs_quotes {
        out.extend_from_slice(value.as_bytes());
        return;
    }
    out.push(b'"');
    for byte in value.as_bytes() {
        if *byte == b'"' {
            out.extend_from_slice(b"\"\"");
        } else {
            out.push(*byte);
        }
    }
    out.push(b'"');
}

fn write_json_object(out: &mut Vec<u8>, columns: &[String], row: &[CellValue]) {
    out.push(b'{');
    for (index, (column, cell)) in columns.iter().zip(row.iter()).enumerate() {
        if index > 0 {
            out.push(b',');
        }
        write_json_string(out, column);
        out.push(b':');
        write_json_value(out, cell);
    }
    out.push(b'}');
}

fn write_json_value(out: &mut Vec<u8>, cell: &CellValue) {
    match cell {
        CellValue::Null => out.extend_from_slice(b"null"),
        CellValue::Bool(value) => {
            out.extend_from_slice(if *value { b"true" } else { b"false" });
        }
        CellValue::I64(value) => {
            if is_canonical_i64(value) {
                out.extend_from_slice(value.as_bytes());
            } else {
                write_json_string(out, value);
            }
        }
        CellValue::F64(value) => {
            if value.is_finite() {
                let _ = write!(out, "{value}");
            } else if value.is_nan() {
                write_json_string(out, "NaN");
            } else if value.is_sign_positive() {
                write_json_string(out, "Infinity");
            } else {
                write_json_string(out, "-Infinity");
            }
        }
        CellValue::Text(value) | CellValue::Bytes(value) => write_json_string(out, value),
        CellValue::Json(value) => {
            if value.trim().is_empty() {
                out.extend_from_slice(b"null");
            } else {
                out.extend_from_slice(value.as_bytes());
            }
        }
    }
}

fn is_canonical_i64(value: &str) -> bool {
    let digits = value.strip_prefix('-').unwrap_or(value);
    if digits.is_empty() {
        return false;
    }
    if digits == "0" {
        return true;
    }
    if digits.starts_with('0') {
        return false;
    }
    digits.bytes().all(|byte| byte.is_ascii_digit())
}

fn write_json_string(out: &mut Vec<u8>, value: &str) {
    out.push(b'"');
    for character in value.chars() {
        match character {
            '"' => out.extend_from_slice(b"\\\""),
            '\\' => out.extend_from_slice(b"\\\\"),
            '\u{08}' => out.extend_from_slice(b"\\b"),
            '\u{0c}' => out.extend_from_slice(b"\\f"),
            '\n' => out.extend_from_slice(b"\\n"),
            '\r' => out.extend_from_slice(b"\\r"),
            '\t' => out.extend_from_slice(b"\\t"),
            control if (control as u32) < 0x20 => {
                let _ = write!(out, "\\u{:04x}", control as u32);
            }
            other => {
                let mut buffer = [0u8; 4];
                out.extend_from_slice(other.encode_utf8(&mut buffer).as_bytes());
            }
        }
    }
    out.push(b'"');
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::ExportFormat;

    fn csv(columns: &[&str], rows: &[Vec<CellValue>]) -> String {
        let mut formatter = ExportFormatter::new(
            ExportFormat::Csv,
            columns.iter().map(|column| (*column).to_owned()).collect(),
        );
        let mut out = Vec::new();
        formatter.begin(&mut out);
        for row in rows {
            formatter.write_row(row, &mut out).expect("write row");
        }
        formatter.finish(&mut out);
        String::from_utf8(out).expect("utf8")
    }

    fn delimited(format: ExportFormat, columns: &[&str], rows: &[Vec<CellValue>]) -> String {
        let mut formatter = ExportFormatter::new(
            format,
            columns.iter().map(|column| (*column).to_owned()).collect(),
        );
        let mut out = Vec::new();
        formatter.begin(&mut out);
        for row in rows {
            formatter.write_row(row, &mut out).expect("write row");
        }
        formatter.finish(&mut out);
        String::from_utf8(out).expect("utf8")
    }

    #[test]
    fn csv_preserves_precision_null_and_escaping() {
        let rows = vec![
            vec![
                CellValue::I64(i64::MAX.to_string()),
                CellValue::Text("hello, \"world\"\nnext".to_owned()),
                CellValue::Null,
            ],
            vec![
                CellValue::I64(i64::MIN.to_string()),
                CellValue::Text(String::new()),
                CellValue::Bytes("3q2+7w==".to_owned()),
            ],
            vec![
                CellValue::Bool(true),
                CellValue::Json("{\"id\":9223372036854775807}".to_owned()),
                CellValue::F64(1.5),
            ],
        ];
        let output = csv(&["id", "name,display", "note"], &rows);
        assert_eq!(
            output,
            concat!(
                "id,\"name,display\",note\n",
                "9223372036854775807,\"hello, \"\"world\"\"\nnext\",\n",
                "-9223372036854775808,\"\",3q2+7w==\n",
                "true,\"{\"\"id\"\":9223372036854775807}\",1.5\n",
            )
        );
    }

    #[test]
    fn json_and_jsonl_preserve_precision_raw_json_and_null() {
        let columns = ["i64", "json", "bytes", "none", "text"];
        let rows = vec![
            vec![
                CellValue::I64(i64::MAX.to_string()),
                CellValue::Json("{\"id\":9223372036854775807}".to_owned()),
                CellValue::Bytes("3q2+7w==".to_owned()),
                CellValue::Null,
                CellValue::Text("line1\n\"quoted\"\t\\".to_owned()),
            ],
            vec![
                CellValue::I64(i64::MIN.to_string()),
                CellValue::Json("   ".to_owned()),
                CellValue::Bytes(String::new()),
                CellValue::Null,
                CellValue::Bool(false),
            ],
        ];

        let json = delimited(ExportFormat::Json, &columns, &rows);
        assert_eq!(
            json,
            concat!(
                "[",
                "{\"i64\":9223372036854775807,\"json\":{\"id\":9223372036854775807},",
                "\"bytes\":\"3q2+7w==\",\"none\":null,",
                "\"text\":\"line1\\n\\\"quoted\\\"\\t\\\\\"}",
                ",",
                "{\"i64\":-9223372036854775808,\"json\":null,\"bytes\":\"\",",
                "\"none\":null,\"text\":false}",
                "]\n",
            )
        );

        let jsonl = delimited(ExportFormat::Jsonl, &columns, &rows);
        let lines: Vec<&str> = jsonl.lines().collect();
        assert_eq!(lines.len(), 2);
        assert!(lines[0].starts_with("{\"i64\":9223372036854775807"));
        assert!(lines[1].contains("\"json\":null"));
    }

    #[test]
    fn empty_json_result_is_an_empty_array() {
        let output = delimited(ExportFormat::Json, &["id"], &[]);
        assert_eq!(output, "[]\n");
        let output = delimited(ExportFormat::Csv, &["id"], &[]);
        assert_eq!(output, "id\n");
    }

    #[test]
    fn temp_export_guard_cleans_up_unpublished_file() {
        let temp = tempfile::tempdir().expect("tempdir");
        let destination = temp.path().join("export.csv");
        let temp_path = temporary_export_path(&destination).expect("temp path");
        {
            let guard = TempExportGuard::new(temp_path.clone());
            std::fs::write(guard.path(), b"partial").expect("write temp");
            assert!(temp_path.exists());
        }
        assert!(!temp_path.exists());
        assert!(!destination.exists());
    }
}
