//! SQLite storage-class-driven cell decoding.

use rusqlite::types::ValueRef;
use rusqlite::Row;

use crate::error::{AppError, ErrorCode};
use crate::models::CellValue;
use crate::util::encoding::base64_encode;

/// Decodes a single SQLite cell using its actual storage class, not the
/// declared column type.
pub fn decode_value(value: ValueRef<'_>) -> CellValue {
    match value {
        ValueRef::Null => CellValue::Null,
        ValueRef::Integer(value) => CellValue::from_i64(value),
        ValueRef::Real(value) => CellValue::from_f64(value),
        ValueRef::Text(bytes) => match std::str::from_utf8(bytes) {
            Ok(text) => CellValue::Text(text.to_owned()),
            Err(_) => CellValue::Text(String::from_utf8_lossy(bytes).into_owned()),
        },
        ValueRef::Blob(bytes) => CellValue::Bytes(base64_encode(bytes)),
    }
}

/// Decodes all cells of a SQLite row.
pub fn decode_row(row: &Row<'_>) -> Result<Vec<CellValue>, AppError> {
    let count = row.as_ref().column_count();
    let mut cells = Vec::with_capacity(count);
    for index in 0..count {
        let value = row.get_ref(index).map_err(|error| {
            AppError::new(
                ErrorCode::QueryFailed,
                format!("Could not read SQLite column at index {index}: {error}"),
            )
        })?;
        cells.push(decode_value(value));
    }
    Ok(cells)
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::Connection;

    #[test]
    fn decodes_value_ref_edge_cases() {
        assert_eq!(decode_value(ValueRef::Null), CellValue::Null);
        assert_eq!(
            decode_value(ValueRef::Integer(i64::MAX)),
            CellValue::I64("9223372036854775807".into())
        );
        assert_eq!(
            decode_value(ValueRef::Integer(i64::MIN)),
            CellValue::I64("-9223372036854775808".into())
        );
        assert_eq!(decode_value(ValueRef::Real(1.5)), CellValue::F64(1.5));
        assert_eq!(
            decode_value(ValueRef::Real(f64::NAN)),
            CellValue::Text("NaN".into())
        );
        assert_eq!(
            decode_value(ValueRef::Real(f64::INFINITY)),
            CellValue::Text("Infinity".into())
        );
        assert_eq!(
            decode_value(ValueRef::Real(f64::NEG_INFINITY)),
            CellValue::Text("-Infinity".into())
        );
        assert_eq!(
            decode_value(ValueRef::Text(b"hi")),
            CellValue::Text("hi".into())
        );
        assert_eq!(
            decode_value(ValueRef::Blob(&[0xde, 0xad, 0xbe, 0xef])),
            CellValue::Bytes("3q2+7w==".into())
        );
    }

    #[test]
    fn decodes_mixed_sqlite_storage_classes() {
        let conn = Connection::open_in_memory().expect("open memory");
        let mut stmt = conn
            .prepare(
                "SELECT NULL, 9223372036854775807, -9223372036854775808, 1.25, 'text', x'deadbeef', 1e999",
            )
            .expect("prepare");
        let mut rows = stmt.query([]).expect("query");
        let row = rows.next().expect("step").expect("row");
        let values = decode_row(row).expect("decode row");
        assert_eq!(
            values,
            vec![
                CellValue::Null,
                CellValue::I64("9223372036854775807".into()),
                CellValue::I64("-9223372036854775808".into()),
                CellValue::F64(1.25),
                CellValue::Text("text".into()),
                CellValue::Bytes("3q2+7w==".into()),
                CellValue::Text("Infinity".into()),
            ]
        );

        // A single column with mixed storage classes decodes cell by cell.
        let mut mixed = conn
            .prepare(
                "SELECT value FROM (SELECT 1 AS value UNION ALL SELECT 'x' UNION ALL SELECT x'00')",
            )
            .expect("prepare mixed");
        let mut rows = mixed.query([]).expect("query mixed");
        let mut decoded = Vec::new();
        while let Some(row) = rows.next().expect("step mixed") {
            decoded.push(decode_row(row).expect("decode mixed row").remove(0));
        }
        assert_eq!(
            decoded,
            vec![
                CellValue::I64("1".into()),
                CellValue::Text("x".into()),
                CellValue::Bytes("AA==".into()),
            ]
        );
    }
}
