#![no_main]

use dbloon_lib::db::postgres::value::decode_numeric_binary;
use libfuzzer_sys::fuzz_target;

fuzz_target!(|data: &[u8]| {
    if let Ok(text) = decode_numeric_binary(data) {
        assert!(!text.is_empty());
        assert!(
            text == "NaN"
                || text == "Infinity"
                || text == "-Infinity"
                || text
                    .bytes()
                    .all(|byte| byte.is_ascii_digit() || matches!(byte, b'-' | b'.'))
        );
    }
});
