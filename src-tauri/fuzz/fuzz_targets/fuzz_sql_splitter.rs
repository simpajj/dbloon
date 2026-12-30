#![no_main]

use dbloon_lib::util::sql::{leading_keyword, split_statement_spans};
use libfuzzer_sys::fuzz_target;

fuzz_target!(|data: &[u8]| {
    let lossy = String::from_utf8_lossy(data);
    let sql: &str = lossy.as_ref();
    let spans = split_statement_spans(sql);
    let _ = leading_keyword(sql);

    for span in &spans {
        assert!(span.start < span.end);
        assert!(span.end <= sql.len());
        assert!(sql.is_char_boundary(span.start));
        assert!(sql.is_char_boundary(span.end));
        assert!(!span.sql.is_empty());
        assert_eq!(span.sql, sql[span.start..span.end].trim());
    }
    for pair in spans.windows(2) {
        assert!(pair[0].end < pair[1].start);
    }
});
