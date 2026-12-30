//! Pure-Rust SQL statement splitting for single-statement validation.
//!
//! The splitter recognizes single-quoted strings, double-quoted identifiers,
//! `--` line comments, `/* ... */` block comments, and PostgreSQL dollar-quoted
//! bodies (`$$...$$` and `$tag$...$tag$`). Semicolons inside any of those are
//! not statement separators.

/// A non-empty statement extracted from a SQL string.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StatementSpan {
    /// Trimmed SQL text of the statement, excluding the terminating semicolon.
    pub sql: String,
    /// Byte offset of the start of the segment in the original SQL.
    pub start: usize,
    /// Byte offset just before the terminating semicolon (or end of input).
    pub end: usize,
}

/// Splits `sql` into non-empty statements, ignoring whitespace/comment-only
/// segments and trailing semicolons.
pub fn split_statement_spans(sql: &str) -> Vec<StatementSpan> {
    let bytes = sql.as_bytes();
    let len = bytes.len();
    let mut spans = Vec::new();
    let mut i = 0usize;
    let mut segment_start = 0usize;
    let mut has_code = false;

    while i < len {
        match bytes[i] {
            b' ' | b'\t' | b'\r' | b'\n' | 0x0b | 0x0c => {
                i += 1;
            }
            b'-' if i + 1 < len && bytes[i + 1] == b'-' => {
                i += 2;
                while i < len && bytes[i] != b'\n' && bytes[i] != b'\r' {
                    i += 1;
                }
            }
            b'/' if i + 1 < len && bytes[i + 1] == b'*' => {
                i += 2;
                let mut depth = 1usize;
                while i < len && depth > 0 {
                    if i + 1 < len && bytes[i] == b'/' && bytes[i + 1] == b'*' {
                        depth += 1;
                        i += 2;
                    } else if i + 1 < len && bytes[i] == b'*' && bytes[i + 1] == b'/' {
                        depth -= 1;
                        i += 2;
                    } else {
                        i += 1;
                    }
                }
            }
            b'\'' => {
                has_code = true;
                i += 1;
                while i < len {
                    if bytes[i] == b'\'' {
                        if i + 1 < len && bytes[i + 1] == b'\'' {
                            i += 2;
                        } else {
                            i += 1;
                            break;
                        }
                    } else {
                        i += 1;
                    }
                }
            }
            b'"' => {
                has_code = true;
                i += 1;
                while i < len {
                    if bytes[i] == b'"' {
                        if i + 1 < len && bytes[i + 1] == b'"' {
                            i += 2;
                        } else {
                            i += 1;
                            break;
                        }
                    } else {
                        i += 1;
                    }
                }
            }
            b'$' => {
                if let Some(open_end) = dollar_tag_open_end(bytes, i) {
                    has_code = true;
                    let delimiter = &sql[i..open_end];
                    i = open_end;
                    if let Some(relative_end) = sql[i..].find(delimiter) {
                        i += relative_end + delimiter.len();
                    } else {
                        i = len;
                    }
                } else {
                    has_code = true;
                    i += 1;
                }
            }
            b';' => {
                if has_code {
                    push_statement(&mut spans, sql, segment_start, i);
                }
                i += 1;
                segment_start = i;
                has_code = false;
            }
            _ => {
                has_code = true;
                i += 1;
            }
        }
    }

    if has_code {
        push_statement(&mut spans, sql, segment_start, len);
    }

    spans
}

/// Returns the trimmed SQL text of each non-empty statement.
pub fn split_statements(sql: &str) -> Vec<String> {
    split_statement_spans(sql)
        .into_iter()
        .map(|span| span.sql)
        .collect()
}

/// Returns the first SQL keyword (uppercased), skipping leading whitespace and
/// comments. Returns `None` for comment/whitespace-only input.
pub fn leading_keyword(sql: &str) -> Option<String> {
    let bytes = sql.as_bytes();
    let len = bytes.len();
    let mut i = 0usize;
    loop {
        while i < len && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i + 1 < len && bytes[i] == b'-' && bytes[i + 1] == b'-' {
            i += 2;
            while i < len && bytes[i] != b'\n' && bytes[i] != b'\r' {
                i += 1;
            }
            continue;
        }
        if i + 1 < len && bytes[i] == b'/' && bytes[i + 1] == b'*' {
            i += 2;
            let mut depth = 1usize;
            while i < len && depth > 0 {
                if i + 1 < len && bytes[i] == b'/' && bytes[i + 1] == b'*' {
                    depth += 1;
                    i += 2;
                } else if i + 1 < len && bytes[i] == b'*' && bytes[i + 1] == b'/' {
                    depth -= 1;
                    i += 2;
                } else {
                    i += 1;
                }
            }
            continue;
        }
        break;
    }
    let start = i;
    while i < len && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_') {
        i += 1;
    }
    if start == i {
        None
    } else {
        Some(sql[start..i].to_ascii_uppercase())
    }
}

/// A SQL placeholder detected by [`placeholder_occurrences`].
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum Placeholder {
    /// Named parameter `:name` (stored without the leading colon).
    Named(String),
    /// PostgreSQL-style positional parameter `$N` (1-based).
    Positional(u32),
}

impl Placeholder {
    /// Canonical token used by the IPC `QueryParam.name` field.
    pub fn key(&self) -> String {
        match self {
            Self::Named(name) => format!(":{name}"),
            Self::Positional(index) => format!("${index}"),
        }
    }
}

/// Byte range of a placeholder in the original SQL text.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct PlaceholderOccurrence {
    pub start: usize,
    pub end: usize,
    pub placeholder: Placeholder,
}

/// Returns unique placeholders in first-appearance order.
pub fn find_placeholders(sql: &str) -> Vec<Placeholder> {
    let mut seen = std::collections::HashSet::new();
    let mut unique = Vec::new();
    for occurrence in placeholder_occurrences(sql) {
        if seen.insert(occurrence.placeholder.clone()) {
            unique.push(occurrence.placeholder);
        }
    }
    unique
}

/// Finds every `:name` / `$N` placeholder outside strings, quoted identifiers,
/// comments, and PostgreSQL dollar-quoted bodies. `::` casts and `:=`
/// assignments are not placeholders.
pub(crate) fn placeholder_occurrences(sql: &str) -> Vec<PlaceholderOccurrence> {
    let bytes = sql.as_bytes();
    let len = bytes.len();
    let mut occurrences = Vec::new();
    let mut i = 0usize;

    while i < len {
        match bytes[i] {
            b'-' if i + 1 < len && bytes[i + 1] == b'-' => {
                i += 2;
                while i < len && bytes[i] != b'\n' && bytes[i] != b'\r' {
                    i += 1;
                }
            }
            b'/' if i + 1 < len && bytes[i + 1] == b'*' => {
                i += 2;
                let mut depth = 1usize;
                while i < len && depth > 0 {
                    if i + 1 < len && bytes[i] == b'/' && bytes[i + 1] == b'*' {
                        depth += 1;
                        i += 2;
                    } else if i + 1 < len && bytes[i] == b'*' && bytes[i + 1] == b'/' {
                        depth -= 1;
                        i += 2;
                    } else {
                        i += 1;
                    }
                }
            }
            b'\'' => {
                i = skip_quoted(bytes, i, b'\'');
            }
            b'"' => {
                i = skip_quoted(bytes, i, b'"');
            }
            b'`' => {
                i = skip_quoted(bytes, i, b'`');
            }
            b'$' => {
                if let Some(open_end) = dollar_tag_open_end(bytes, i) {
                    let delimiter = &sql[i..open_end];
                    i = open_end;
                    if let Some(relative_end) = sql[i..].find(delimiter) {
                        i += relative_end + delimiter.len();
                    } else {
                        i = len;
                    }
                } else if let Some((index, end)) = positional_at(bytes, i) {
                    occurrences.push(PlaceholderOccurrence {
                        start: i,
                        end,
                        placeholder: Placeholder::Positional(index),
                    });
                    i = end;
                } else {
                    i += 1;
                }
            }
            b':' => {
                if i + 1 < len && (bytes[i + 1] == b':' || bytes[i + 1] == b'=') {
                    i += 2;
                } else if let Some((name, end)) = named_at(bytes, i) {
                    occurrences.push(PlaceholderOccurrence {
                        start: i,
                        end,
                        placeholder: Placeholder::Named(name),
                    });
                    i = end;
                } else {
                    i += 1;
                }
            }
            _ => i += 1,
        }
    }

    occurrences
}

fn skip_quoted(bytes: &[u8], start: usize, quote: u8) -> usize {
    let len = bytes.len();
    let mut i = start + 1;
    while i < len {
        if bytes[i] == quote {
            if i + 1 < len && bytes[i + 1] == quote {
                i += 2;
            } else {
                return i + 1;
            }
        } else {
            i += 1;
        }
    }
    i
}

fn positional_at(bytes: &[u8], start: usize) -> Option<(u32, usize)> {
    if start > 0 && is_identifier_continue(bytes[start - 1]) {
        return None;
    }
    let len = bytes.len();
    let mut j = start + 1;
    if j >= len || !bytes[j].is_ascii_digit() {
        return None;
    }
    let digits_start = j;
    while j < len && bytes[j].is_ascii_digit() {
        j += 1;
    }
    if j < len && is_identifier_continue(bytes[j]) {
        return None;
    }
    let mut value: u64 = 0;
    for &digit in &bytes[digits_start..j] {
        value = value.checked_mul(10)?;
        value = value.checked_add(u64::from(digit - b'0'))?;
        if value > u64::from(u32::MAX) {
            return None;
        }
    }
    if value == 0 {
        return None;
    }
    u32::try_from(value).ok().map(|index| (index, j))
}

fn named_at(bytes: &[u8], start: usize) -> Option<(String, usize)> {
    let len = bytes.len();
    let mut j = start + 1;
    if j >= len || !(bytes[j].is_ascii_alphabetic() || bytes[j] == b'_') {
        return None;
    }
    j += 1;
    while j < len && (bytes[j].is_ascii_alphanumeric() || bytes[j] == b'_') {
        j += 1;
    }
    std::str::from_utf8(&bytes[start + 1..j])
        .ok()
        .map(|name| (name.to_owned(), j))
}

fn push_statement(spans: &mut Vec<StatementSpan>, sql: &str, start: usize, end: usize) {
    let raw = &sql[start..end];
    let trimmed = raw.trim();
    if !trimmed.is_empty() {
        spans.push(StatementSpan {
            sql: trimmed.to_owned(),
            start,
            end,
        });
    }
}

fn dollar_tag_open_end(bytes: &[u8], start: usize) -> Option<usize> {
    let len = bytes.len();
    // A dollar-quote tag must not be part of a preceding identifier (for
    // example `foo$bar$` is an identifier, not a dollar-quoted string).
    if start > 0 && is_identifier_continue(bytes[start - 1]) {
        return None;
    }
    let mut j = start + 1;
    if j >= len {
        return None;
    }
    if bytes[j] == b'$' {
        return Some(j + 1);
    }
    if !(bytes[j].is_ascii_alphabetic() || bytes[j] == b'_') {
        return None;
    }
    j += 1;
    while j < len && (bytes[j].is_ascii_alphanumeric() || bytes[j] == b'_') {
        j += 1;
    }
    if j < len && bytes[j] == b'$' {
        Some(j + 1)
    } else {
        None
    }
}

fn is_identifier_continue(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'$' || !byte.is_ascii()
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;

    #[test]
    fn splits_plain_statements_and_ignores_trailing_semicolons() {
        assert_eq!(
            split_statements("SELECT 1; SELECT 2;"),
            vec!["SELECT 1", "SELECT 2"]
        );
        assert!(split_statements("   ; ; -- only a comment\n/* block ; */").is_empty());
        assert_eq!(split_statements(" SELECT 1 "), vec!["SELECT 1"]);
    }

    #[test]
    fn ignores_semicolons_in_strings_identifiers_and_comments() {
        let sql = "SELECT 'a;b''c', \"semi;col\" -- ; comment\nFROM t /* ; block */;";
        assert_eq!(
            split_statements(sql),
            vec!["SELECT 'a;b''c', \"semi;col\" -- ; comment\nFROM t /* ; block */"]
        );

        let two = "SELECT ';' ; SELECT ';'";
        assert_eq!(split_statements(two), vec!["SELECT ';'", "SELECT ';'"]);
    }

    #[test]
    fn ignores_semicolons_in_postgres_dollar_quoted_bodies() {
        let sql =
            "CREATE FUNCTION f() RETURNS int AS $$ BEGIN; RETURN 1; END; $$ LANGUAGE plpgsql;";
        assert_eq!(split_statements(sql).len(), 1);
        assert!(split_statements(sql)[0].contains("BEGIN; RETURN 1; END;"));

        let tagged = "SELECT $body$it's; a $tag$ test$body$; SELECT 2";
        assert_eq!(
            split_statements(tagged),
            vec!["SELECT $body$it's; a $tag$ test$body$", "SELECT 2"]
        );

        // `$1` is a parameter placeholder, not a dollar-quote tag.
        assert_eq!(
            split_statements("SELECT $1; SELECT $2"),
            vec!["SELECT $1", "SELECT $2"]
        );
    }

    #[test]
    fn leading_keyword_skips_comments_and_whitespace() {
        assert_eq!(
            leading_keyword("  -- hi\n /* c */ select 1").as_deref(),
            Some("SELECT")
        );
        assert_eq!(leading_keyword("-- only comment").as_deref(), None);
    }

    #[test]
    fn dollar_tag_after_identifier_does_not_start_dollar_quote() {
        let sql = "SELECT foo$bar$ FROM t; SELECT 2";
        assert_eq!(
            split_statements(sql),
            vec!["SELECT foo$bar$ FROM t", "SELECT 2"]
        );
    }

    fn token_sql_strategy() -> impl Strategy<Value = String> {
        let tokens = vec![
            "'", "\"", "--", "/*", "*/", "$$", "$tag$", "$fn_1$", "$1", ";", "\0", "SELECT", " ",
            "\n", "\r", "é", "🚀", "((", "))",
        ];
        prop::collection::vec(
            prop_oneof![
                prop::sample::select(tokens).prop_map(str::to_owned),
                any::<char>().prop_map(|ch| ch.to_string()),
            ],
            0..48,
        )
        .prop_map(|parts| parts.concat())
    }

    fn arbitrary_sql_string() -> impl Strategy<Value = String> {
        prop_oneof![any::<String>(), token_sql_strategy()]
    }

    proptest! {
        #[test]
        fn split_statement_spans_are_valid_for_arbitrary_sql(sql in arbitrary_sql_string()) {
            let spans = split_statement_spans(&sql);
            let _ = leading_keyword(&sql);

            for span in &spans {
                prop_assert!(span.start < span.end);
                prop_assert!(span.end <= sql.len());
                prop_assert!(sql.is_char_boundary(span.start));
                prop_assert!(sql.is_char_boundary(span.end));
                prop_assert!(!span.sql.is_empty());
                prop_assert_eq!(span.sql.as_str(), sql[span.start..span.end].trim());
            }
            for pair in spans.windows(2) {
                prop_assert!(pair[0].end < pair[1].start);
            }
        }

        #[test]
        fn semicolons_inside_single_quoted_strings_do_not_split(content in any::<String>()) {
            let escaped = format!("pre;{content};post").replace('\'', "''");
            let first = format!("SELECT '{escaped}'");
            let sql = format!("{first}; SELECT 2");
            let spans = split_statement_spans(&sql);
            prop_assert_eq!(spans.len(), 2);
            prop_assert_eq!(spans[0].sql.as_str(), first.as_str());
            prop_assert_eq!(spans[1].sql.as_str(), "SELECT 2");
        }

        #[test]
        fn semicolons_inside_double_quoted_identifiers_do_not_split(content in any::<String>()) {
            let escaped = format!("pre;{content};post").replace('"', "\"\"");
            let first = format!("SELECT \"{escaped}\"");
            let sql = format!("{first}; SELECT 2");
            let spans = split_statement_spans(&sql);
            prop_assert_eq!(spans.len(), 2);
            prop_assert_eq!(spans[0].sql.as_str(), first.as_str());
            prop_assert_eq!(spans[1].sql.as_str(), "SELECT 2");
        }

        #[test]
        fn semicolons_inside_line_comments_do_not_split(content in any::<String>()) {
            let clean = format!("pre;{content};post")
                .replace('\n', " ")
                .replace('\r', " ");
            let first = format!("-- {clean}\nSELECT 1");
            let sql = format!("{first}; SELECT 2");
            let spans = split_statement_spans(&sql);
            prop_assert_eq!(spans.len(), 2);
            prop_assert_eq!(spans[0].sql.as_str(), first.as_str());
            prop_assert_eq!(spans[1].sql.as_str(), "SELECT 2");
        }

        #[test]
        fn semicolons_inside_block_comments_do_not_split(content in any::<String>()) {
            let clean = format!("pre;{content};post")
                .replace("/*", "/ *")
                .replace("*/", "* /");
            let first = format!("SELECT /* {clean} */ 1");
            let sql = format!("{first}; SELECT 2");
            let spans = split_statement_spans(&sql);
            prop_assert_eq!(spans.len(), 2);
            prop_assert_eq!(spans[0].sql.as_str(), first.as_str());
            prop_assert_eq!(spans[1].sql.as_str(), "SELECT 2");
        }

        #[test]
        fn semicolons_inside_dollar_quoted_bodies_do_not_split(
            content in any::<String>(),
            tag in prop::sample::select(vec!["$$", "$tag$", "$fn_1$"]),
        ) {
            let body = format!("pre;{content};post").replace(tag, "");
            let first = format!("SELECT {tag}{body}{tag}");
            let sql = format!("{first}; SELECT 2");
            let spans = split_statement_spans(&sql);
            prop_assert_eq!(spans.len(), 2);
            prop_assert_eq!(spans[0].sql.as_str(), first.as_str());
            prop_assert_eq!(spans[1].sql.as_str(), "SELECT 2");
        }
    }
}
