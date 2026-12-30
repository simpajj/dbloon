use serde::{Deserialize, Serialize};
use ts_rs::TS;

/// Precision-safe database cell value.
///
/// Integers (`I64`) and arbitrary-precision decimals are represented as decimal
/// strings and are never transported as JSON numbers.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
#[serde(tag = "type", content = "value")]
pub enum CellValue {
    #[serde(rename = "null")]
    Null,
    #[serde(rename = "bool")]
    Bool(bool),
    /// Signed 64-bit integer encoded as a canonical decimal string.
    #[serde(rename = "i64")]
    I64(String),
    /// Finite IEEE-754 float; non-finite values are encoded as `Text`.
    #[serde(rename = "f64")]
    F64(f64),
    #[serde(rename = "text")]
    Text(String),
    /// Raw JSON text (never pre-parsed into JS numbers).
    #[serde(rename = "json")]
    Json(String),
    /// Base64-encoded binary data.
    #[serde(rename = "bytes")]
    Bytes(String),
}

impl CellValue {
    /// Construct an integer cell from a signed 64-bit integer.
    pub fn from_i64(value: i64) -> Self {
        Self::I64(value.to_string())
    }

    /// Construct a float cell, falling back to text for non-finite values.
    pub fn from_f64(value: f64) -> Self {
        if value.is_finite() {
            Self::F64(value)
        } else if value.is_nan() {
            Self::Text("NaN".to_owned())
        } else if value.is_sign_positive() {
            Self::Text("Infinity".to_owned())
        } else {
            Self::Text("-Infinity".to_owned())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::CellValue;
    use proptest::prelude::*;
    use serde_json::{json, Value};

    #[test]
    fn cell_value_serialization_preserves_precision() {
        let max = CellValue::from_i64(i64::MAX);
        assert_eq!(
            serde_json::to_value(&max).expect("serialize i64"),
            json!({ "type": "i64", "value": "9223372036854775807" })
        );
        assert!(matches!(serde_json::to_value(&max), Ok(Value::Object(_))));

        let numeric = CellValue::Text("123456789012345678901234567890.0001".into());
        assert_eq!(
            serde_json::to_value(&numeric).expect("serialize decimal text"),
            json!({ "type": "text", "value": "123456789012345678901234567890.0001" })
        );

        assert_eq!(
            serde_json::to_value(CellValue::Null).expect("serialize null"),
            json!({ "type": "null" })
        );
        assert_eq!(
            serde_json::to_value(CellValue::Bool(true)).expect("serialize bool"),
            json!({ "type": "bool", "value": true })
        );
        assert_eq!(
            serde_json::to_value(CellValue::F64(1.5)).expect("serialize f64"),
            json!({ "type": "f64", "value": 1.5 })
        );
        assert_eq!(
            serde_json::to_value(CellValue::Json(r#"{"id":9223372036854775807}"#.into()))
                .expect("serialize json"),
            json!({ "type": "json", "value": "{\"id\":9223372036854775807}" })
        );
        assert_eq!(
            serde_json::to_value(CellValue::Bytes("3q2+7w==".into())).expect("serialize bytes"),
            json!({ "type": "bytes", "value": "3q2+7w==" })
        );

        let non_finite = CellValue::from_f64(f64::INFINITY);
        assert_eq!(non_finite, CellValue::Text("Infinity".into()));
        assert_eq!(CellValue::from_f64(f64::NAN), CellValue::Text("NaN".into()));
    }

    #[test]
    fn cell_value_round_trips_through_json() {
        let values = vec![
            CellValue::Null,
            CellValue::Bool(false),
            CellValue::I64("-9223372036854775808".into()),
            CellValue::F64(-3.25),
            CellValue::Text("hello".into()),
            CellValue::Json(r#"{"ok":true}"#.into()),
            CellValue::Bytes("3q2+7w==".into()),
        ];

        for value in values {
            let encoded = serde_json::to_string(&value).expect("serialize cell");
            let decoded: CellValue = serde_json::from_str(&encoded).expect("deserialize cell");
            assert_eq!(decoded, value);
        }
    }

    fn i64_strategy() -> impl Strategy<Value = i64> {
        prop_oneof![
            Just(i64::MIN),
            Just(i64::MAX),
            Just(0),
            Just(-1),
            Just(1),
            any::<i64>(),
        ]
    }

    proptest! {
        #[test]
        fn i64_cells_round_trip_as_json_strings(value in i64_strategy()) {
            let expected = value.to_string();
            let cell = CellValue::from_i64(value);
            let encoded = serde_json::to_value(&cell).expect("serialize i64");
            prop_assert_eq!(encoded.get("type").and_then(Value::as_str), Some("i64"));
            prop_assert_eq!(
                encoded.get("value").and_then(Value::as_str),
                Some(expected.as_str())
            );
            prop_assert!(!encoded.get("value").is_some_and(Value::is_number));

            let serialized = serde_json::to_string(&cell).expect("serialize i64 text");
            let reparsed: Value = serde_json::from_str(&serialized).expect("parse i64 json");
            prop_assert_eq!(
                reparsed.get("value").and_then(Value::as_str),
                Some(expected.as_str())
            );
            let decoded: CellValue =
                serde_json::from_str(&serialized).expect("deserialize i64 cell");
            prop_assert_eq!(decoded, cell);
        }

        #[test]
        fn float_guard_never_puts_non_finite_in_f64_cells(bits in any::<u64>()) {
            let value = f64::from_bits(bits);
            let cell = CellValue::from_f64(value);
            match &cell {
                CellValue::F64(stored) => {
                    prop_assert!(stored.is_finite());
                    prop_assert_eq!(stored.to_bits(), value.to_bits());
                }
                CellValue::Text(text) => {
                    prop_assert!(!value.is_finite());
                    let expected = if value.is_nan() {
                        "NaN"
                    } else if value.is_sign_positive() {
                        "Infinity"
                    } else {
                        "-Infinity"
                    };
                    prop_assert_eq!(text.as_str(), expected);
                }
                other => prop_assert!(false, "unexpected cell value: {other:?}"),
            }

            let encoded = serde_json::to_value(&cell).expect("serialize float cell");
            if matches!(cell, CellValue::F64(_)) {
                prop_assert!(
                    encoded
                        .get("value")
                        .and_then(Value::as_f64)
                        .is_some_and(f64::is_finite)
                );
            }
        }
    }
}
