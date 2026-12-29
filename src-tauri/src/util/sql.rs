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

#[cfg(test)]
mod tests {
    use super::*;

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
}
