//! OID-driven PostgreSQL value decoders.
//!
//! Strict binary decoders are provided for the scalar types listed in the
//! architecture contract. Domains resolve to their base type, enums decode as
//! text, and any other OID (including arrays, ranges, composites, and
//! extension types) causes the query to use PostgreSQL's text output format
//! for every column and decode to `CellValue::Text`.

use tokio_postgres::types::{FromSql, Kind, Type};

use crate::error::{AppError, ErrorCode};
use crate::models::CellValue;
use crate::util::encoding::base64_encode;

/// Raw binary bytes of a non-NULL PostgreSQL value, regardless of OID.
pub struct RawBytes(pub Vec<u8>);

impl<'a> FromSql<'a> for RawBytes {
    fn from_sql(
        _ty: &Type,
        raw: &'a [u8],
    ) -> Result<Self, Box<dyn std::error::Error + Sync + Send>> {
        Ok(Self(raw.to_vec()))
    }

    fn accepts(_ty: &Type) -> bool {
        true
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum BinaryKind {
    Bool,
    Int2,
    Int4,
    Int8,
    Oid,
    Float4,
    Float8,
    Numeric,
    Text,
    Uuid,
    Date,
    Time,
    Timestamp,
    Timestamptz,
    Interval,
    Json,
    Jsonb,
    Bytea,
    Enum,
}

/// Returns whether a type has a strict binary decoder in this phase.
pub fn supports_binary(ty: &Type) -> bool {
    binary_kind(ty).is_some()
}

fn binary_kind(ty: &Type) -> Option<BinaryKind> {
    match ty.kind() {
        Kind::Domain(inner) => binary_kind(inner),
        Kind::Enum(_) => Some(BinaryKind::Enum),
        Kind::Array(_)
        | Kind::Composite(_)
        | Kind::Range(_)
        | Kind::Multirange(_)
        | Kind::Pseudo => None,
        Kind::Simple | _ => {
            let oid = ty.oid();
            if oid == Type::BOOL.oid() {
                Some(BinaryKind::Bool)
            } else if oid == Type::INT2.oid() {
                Some(BinaryKind::Int2)
            } else if oid == Type::INT4.oid() {
                Some(BinaryKind::Int4)
            } else if oid == Type::INT8.oid() {
                Some(BinaryKind::Int8)
            } else if oid == Type::OID.oid() {
                Some(BinaryKind::Oid)
            } else if oid == Type::FLOAT4.oid() {
                Some(BinaryKind::Float4)
            } else if oid == Type::FLOAT8.oid() {
                Some(BinaryKind::Float8)
            } else if oid == Type::NUMERIC.oid() {
                Some(BinaryKind::Numeric)
            } else if oid == Type::TEXT.oid()
                || oid == Type::VARCHAR.oid()
                || oid == Type::BPCHAR.oid()
                || oid == Type::NAME.oid()
            {
                Some(BinaryKind::Text)
            } else if oid == Type::UUID.oid() {
                Some(BinaryKind::Uuid)
            } else if oid == Type::DATE.oid() {
                Some(BinaryKind::Date)
            } else if oid == Type::TIME.oid() {
                Some(BinaryKind::Time)
            } else if oid == Type::TIMESTAMP.oid() {
                Some(BinaryKind::Timestamp)
            } else if oid == Type::TIMESTAMPTZ.oid() {
                Some(BinaryKind::Timestamptz)
            } else if oid == Type::INTERVAL.oid() {
                Some(BinaryKind::Interval)
            } else if oid == Type::JSON.oid() {
                Some(BinaryKind::Json)
            } else if oid == Type::JSONB.oid() {
                Some(BinaryKind::Jsonb)
            } else if oid == Type::BYTEA.oid() {
                Some(BinaryKind::Bytea)
            } else {
                None
            }
        }
    }
}

fn decode_error(message: impl Into<String>) -> AppError {
    AppError::new(ErrorCode::QueryFailed, message.into())
}

fn require_len(raw: &[u8], len: usize, type_name: &str) -> Result<(), AppError> {
    if raw.len() != len {
        return Err(decode_error(format!(
            "Unexpected binary length {} for PostgreSQL {type_name} value (expected {len}).",
            raw.len()
        )));
    }
    Ok(())
}

fn be_i16(raw: &[u8]) -> Result<i16, AppError> {
    let bytes: [u8; 2] = raw
        .try_into()
        .map_err(|_| decode_error("Invalid int2/header length."))?;
    Ok(i16::from_be_bytes(bytes))
}

fn be_u16(raw: &[u8]) -> Result<u16, AppError> {
    let bytes: [u8; 2] = raw
        .try_into()
        .map_err(|_| decode_error("Invalid uint16/header length."))?;
    Ok(u16::from_be_bytes(bytes))
}

fn be_i32(raw: &[u8]) -> Result<i32, AppError> {
    let bytes: [u8; 4] = raw
        .try_into()
        .map_err(|_| decode_error("Invalid int4 length."))?;
    Ok(i32::from_be_bytes(bytes))
}

fn be_u32(raw: &[u8]) -> Result<u32, AppError> {
    let bytes: [u8; 4] = raw
        .try_into()
        .map_err(|_| decode_error("Invalid uint32 length."))?;
    Ok(u32::from_be_bytes(bytes))
}

fn be_i64(raw: &[u8]) -> Result<i64, AppError> {
    let bytes: [u8; 8] = raw
        .try_into()
        .map_err(|_| decode_error("Invalid int8 length."))?;
    Ok(i64::from_be_bytes(bytes))
}

/// Decodes a PostgreSQL binary `numeric` payload into an exact decimal string.
///
/// The wire format is: `ndigits: i16`, `weight: i16`, `sign: u16`,
/// `dscale: i16`, followed by `ndigits` base-10000 digits as `u16`. This never
/// routes through floating point.
pub fn decode_numeric_binary(raw: &[u8]) -> Result<String, AppError> {
    if raw.len() < 8 {
        return Err(decode_error(
            "PostgreSQL numeric binary payload is too short.",
        ));
    }
    let ndigits = i32::from(be_i16(&raw[0..2])?);
    let weight = i32::from(be_i16(&raw[2..4])?);
    let sign = be_u16(&raw[4..6])?;
    let dscale = i32::from(be_i16(&raw[6..8])?);

    if ndigits < 0 || dscale < 0 {
        return Err(decode_error("PostgreSQL numeric binary header is invalid."));
    }
    let ndigits = usize::try_from(ndigits)
        .map_err(|_| decode_error("PostgreSQL numeric digit count is invalid."))?;
    let expected_len = 8usize.saturating_add(ndigits.saturating_mul(2));
    if raw.len() < expected_len {
        return Err(decode_error(
            "PostgreSQL numeric binary digits are truncated.",
        ));
    }

    match sign {
        0xC000 => return Ok("NaN".to_owned()),
        0xD000 => return Ok("Infinity".to_owned()),
        0xF000 => return Ok("-Infinity".to_owned()),
        0x0000 | 0x4000 => {}
        _ => return Err(decode_error("PostgreSQL numeric has an unknown sign.")),
    }

    let mut digits = Vec::with_capacity(ndigits);
    for index in 0..ndigits {
        let offset = 8 + index * 2;
        digits.push(be_u16(&raw[offset..offset + 2])?);
    }

    let dscale_usize = usize::try_from(dscale)
        .map_err(|_| decode_error("PostgreSQL numeric display scale is invalid."))?;

    let mut integer_part = String::new();
    if weight >= 0 {
        for exponent in (0..=weight).rev() {
            let digit_index = weight - exponent;
            let digit = digits
                .get(usize::try_from(digit_index).unwrap_or(usize::MAX))
                .copied()
                .unwrap_or(0);
            if integer_part.is_empty() {
                if digit != 0 || exponent == 0 {
                    integer_part.push_str(&digit.to_string());
                }
            } else {
                integer_part.push_str(&format!("{digit:04}"));
            }
        }
    }
    if integer_part.is_empty() {
        integer_part.push('0');
    }

    let mut fractional_part = String::new();
    if dscale_usize > 0 {
        let groups = dscale_usize.div_ceil(4);
        for group in 1..=groups {
            let exponent = -(group as i32);
            let digit_index = weight - exponent;
            let digit = if digit_index >= 0 {
                digits
                    .get(usize::try_from(digit_index).unwrap_or(usize::MAX))
                    .copied()
                    .unwrap_or(0)
            } else {
                0
            };
            fractional_part.push_str(&format!("{digit:04}"));
        }
        fractional_part.truncate(dscale_usize);
    }

    let any_nonzero = digits.iter().any(|&digit| digit != 0);
    let negative = sign == 0x4000 && any_nonzero;

    let mut result = String::new();
    if negative {
        result.push('-');
    }
    result.push_str(&integer_part);
    if dscale_usize > 0 {
        result.push('.');
        result.push_str(&fractional_part);
    }
    Ok(result)
}

pub fn decode_binary_value(ty: &Type, raw: Option<&[u8]>) -> Result<CellValue, AppError> {
    let Some(raw) = raw else {
        return Ok(CellValue::Null);
    };
    let kind = binary_kind(ty).ok_or_else(|| {
        decode_error(format!(
            "PostgreSQL type '{}' does not have a binary decoder.",
            ty.name()
        ))
    })?;

    match kind {
        BinaryKind::Bool => {
            require_len(raw, 1, "bool")?;
            Ok(CellValue::Bool(raw[0] != 0))
        }
        BinaryKind::Int2 => {
            require_len(raw, 2, "int2")?;
            Ok(CellValue::from_i64(i64::from(be_i16(raw)?)))
        }
        BinaryKind::Int4 => {
            require_len(raw, 4, "int4")?;
            Ok(CellValue::from_i64(i64::from(be_i32(raw)?)))
        }
        BinaryKind::Int8 => {
            require_len(raw, 8, "int8")?;
            Ok(CellValue::from_i64(be_i64(raw)?))
        }
        BinaryKind::Oid => {
            require_len(raw, 4, "oid")?;
            Ok(CellValue::I64(u64::from(be_u32(raw)?).to_string()))
        }
        BinaryKind::Float4 => {
            require_len(raw, 4, "float4")?;
            let value = f32::from_bits(be_u32(raw)?);
            Ok(CellValue::from_f64(f64::from(value)))
        }
        BinaryKind::Float8 => {
            require_len(raw, 8, "float8")?;
            let bits = u64::from_be_bytes(
                raw.try_into()
                    .map_err(|_| decode_error("Invalid float8 length."))?,
            );
            Ok(CellValue::from_f64(f64::from_bits(bits)))
        }
        BinaryKind::Numeric => Ok(CellValue::Text(decode_numeric_binary(raw)?)),
        BinaryKind::Text | BinaryKind::Enum => {
            let text = std::str::from_utf8(raw)
                .map_err(|_| decode_error("PostgreSQL text value is not valid UTF-8."))?;
            Ok(CellValue::Text(text.to_owned()))
        }
        BinaryKind::Uuid => {
            require_len(raw, 16, "uuid")?;
            let mut hex = String::with_capacity(32);
            for byte in raw {
                hex.push_str(&format!("{byte:02x}"));
            }
            Ok(CellValue::Text(format!(
                "{}-{}-{}-{}-{}",
                &hex[0..8],
                &hex[8..12],
                &hex[12..16],
                &hex[16..20],
                &hex[20..32]
            )))
        }
        BinaryKind::Date => {
            require_len(raw, 4, "date")?;
            let days = be_i32(raw)?;
            let text = if days == i32::MAX {
                "infinity".to_owned()
            } else if days == i32::MIN {
                "-infinity".to_owned()
            } else {
                let (year, month, day) = civil_from_days(i64::from(days) + 10_957);
                format!("{year:04}-{month:02}-{day:02}")
            };
            Ok(CellValue::Text(text))
        }
        BinaryKind::Time => {
            require_len(raw, 8, "time")?;
            let micros = be_i64(raw)?;
            let text = format_time_micros(micros);
            Ok(CellValue::Text(text))
        }
        BinaryKind::Timestamp => {
            require_len(raw, 8, "timestamp")?;
            let micros = be_i64(raw)?;
            Ok(CellValue::Text(format_timestamp_micros(micros, false)))
        }
        BinaryKind::Timestamptz => {
            require_len(raw, 8, "timestamptz")?;
            let micros = be_i64(raw)?;
            Ok(CellValue::Text(format_timestamp_micros(micros, true)))
        }
        BinaryKind::Interval => {
            require_len(raw, 16, "interval")?;
            let micros = be_i64(&raw[0..8])?;
            let days = be_i32(&raw[8..12])?;
            let months = be_i32(&raw[12..16])?;
            Ok(CellValue::Text(format_interval(micros, days, months)))
        }
        BinaryKind::Json => {
            let text = std::str::from_utf8(raw)
                .map_err(|_| decode_error("PostgreSQL json value is not valid UTF-8."))?;
            Ok(CellValue::Json(text.to_owned()))
        }
        BinaryKind::Jsonb => {
            if raw.is_empty() {
                return Err(decode_error("PostgreSQL jsonb payload is empty."));
            }
            if raw[0] != 1 {
                return Err(decode_error(format!(
                    "Unsupported PostgreSQL jsonb binary version {}.",
                    raw[0]
                )));
            }
            let text = std::str::from_utf8(&raw[1..])
                .map_err(|_| decode_error("PostgreSQL jsonb value is not valid UTF-8."))?;
            Ok(CellValue::Json(text.to_owned()))
        }
        BinaryKind::Bytea => Ok(CellValue::Bytes(base64_encode(raw))),
    }
}

/// Decodes a value received through the PostgreSQL simple-query text protocol.
pub fn decode_text_value(ty: &Type, raw: Option<&str>) -> CellValue {
    let Some(raw) = raw else {
        return CellValue::Null;
    };
    let Some(kind) = binary_kind(ty) else {
        return CellValue::Text(raw.to_owned());
    };

    match kind {
        BinaryKind::Bool => match raw {
            "t" | "true" => CellValue::Bool(true),
            "f" | "false" => CellValue::Bool(false),
            _ => CellValue::Text(raw.to_owned()),
        },
        BinaryKind::Int2 | BinaryKind::Int4 | BinaryKind::Int8 | BinaryKind::Oid => {
            match raw.parse::<i128>() {
                Ok(value) => match i64::try_from(value) {
                    Ok(value) => CellValue::from_i64(value),
                    Err(_) => CellValue::Text(raw.to_owned()),
                },
                Err(_) => CellValue::Text(raw.to_owned()),
            }
        }
        BinaryKind::Float4 | BinaryKind::Float8 => match raw.parse::<f64>() {
            Ok(value) => CellValue::from_f64(value),
            Err(_) => CellValue::Text(raw.to_owned()),
        },
        BinaryKind::Numeric
        | BinaryKind::Text
        | BinaryKind::Uuid
        | BinaryKind::Date
        | BinaryKind::Time
        | BinaryKind::Timestamp
        | BinaryKind::Timestamptz
        | BinaryKind::Interval
        | BinaryKind::Enum => CellValue::Text(raw.to_owned()),
        BinaryKind::Json | BinaryKind::Jsonb => CellValue::Json(raw.to_owned()),
        BinaryKind::Bytea => match decode_bytea_text(raw) {
            Some(bytes) => CellValue::Bytes(base64_encode(&bytes)),
            None => CellValue::Text(raw.to_owned()),
        },
    }
}

fn decode_bytea_text(raw: &str) -> Option<Vec<u8>> {
    let hex = raw.strip_prefix("\\x")?;
    if hex.len() % 2 != 0 {
        return None;
    }
    let bytes = hex.as_bytes();
    let mut out = Vec::with_capacity(bytes.len() / 2);
    let mut index = 0;
    while index < bytes.len() {
        let high = hex_nibble(bytes[index])?;
        let low = hex_nibble(bytes[index + 1])?;
        out.push((high << 4) | low);
        index += 2;
    }
    Some(out)
}

fn hex_nibble(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

fn format_time_micros(micros: i64) -> String {
    let total_seconds = micros.div_euclid(1_000_000);
    let fraction = micros.rem_euclid(1_000_000);
    let hours = total_seconds / 3600;
    let minutes = (total_seconds % 3600) / 60;
    let seconds = total_seconds % 60;
    format_hms(hours, minutes, seconds, fraction)
}

fn format_hms(hours: i64, minutes: i64, seconds: i64, fraction: i64) -> String {
    if fraction == 0 {
        format!("{hours:02}:{minutes:02}:{seconds:02}")
    } else {
        let mut frac = format!("{fraction:06}");
        while frac.ends_with('0') {
            frac.pop();
        }
        format!("{hours:02}:{minutes:02}:{seconds:02}.{frac}")
    }
}

fn format_timestamp_micros(micros: i64, with_tz: bool) -> String {
    if micros == i64::MAX {
        return "infinity".to_owned();
    }
    if micros == i64::MIN {
        return "-infinity".to_owned();
    }
    const MICROS_PER_DAY: i64 = 86_400_000_000;
    let days = micros.div_euclid(MICROS_PER_DAY);
    let day_micros = micros.rem_euclid(MICROS_PER_DAY);
    let (year, month, day) = civil_from_days(days + 10_957);
    let time = format_time_micros(day_micros);
    if with_tz {
        format!("{year:04}-{month:02}-{day:02} {time}+00")
    } else {
        format!("{year:04}-{month:02}-{day:02} {time}")
    }
}

fn format_interval(micros: i64, days: i32, months: i32) -> String {
    let mut parts: Vec<String> = Vec::new();
    let years = months / 12;
    let remaining_months = months % 12;
    if years != 0 {
        let unit = if years.abs() == 1 { "year" } else { "years" };
        parts.push(format!("{years} {unit}"));
    }
    if remaining_months != 0 {
        let unit = if remaining_months.abs() == 1 {
            "mon"
        } else {
            "mons"
        };
        parts.push(format!("{remaining_months} {unit}"));
    }
    if days != 0 {
        let unit = if days.abs() == 1 { "day" } else { "days" };
        parts.push(format!("{days} {unit}"));
    }
    if micros != 0 || parts.is_empty() {
        let negative = micros < 0;
        let abs = micros.unsigned_abs();
        let total_seconds = abs / 1_000_000;
        let fraction = abs % 1_000_000;
        let hours = total_seconds / 3600;
        let minutes = (total_seconds % 3600) / 60;
        let seconds = total_seconds % 60;
        let time = format_hms(
            i64::try_from(hours).unwrap_or(i64::MAX),
            i64::try_from(minutes).unwrap_or(0),
            i64::try_from(seconds).unwrap_or(0),
            i64::try_from(fraction).unwrap_or(0),
        );
        if negative {
            parts.push(format!("-{time}"));
        } else {
            parts.push(time);
        }
    }
    parts.join(" ")
}

/// Converts days since 1970-01-01 to a proleptic Gregorian (year, month, day).
fn civil_from_days(days_since_unix_epoch: i64) -> (i64, i64, i64) {
    let z = days_since_unix_epoch + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097; // [0, 146096]
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365; // [0, 399]
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100); // [0, 365]
    let mp = (5 * doy + 2) / 153; // [0, 11]
    let d = doy - (153 * mp + 2) / 5 + 1; // [1, 31]
    let m = mp + if mp < 10 { 3 } else { -9 }; // [1, 12]
    let y = y + i64::from(m <= 2);
    (y, m, d)
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;

    fn numeric_bytes(weight: i16, sign: u16, dscale: i16, digits: &[u16]) -> Vec<u8> {
        let mut bytes = Vec::new();
        bytes.extend_from_slice(&(digits.len() as i16).to_be_bytes());
        bytes.extend_from_slice(&weight.to_be_bytes());
        bytes.extend_from_slice(&sign.to_be_bytes());
        bytes.extend_from_slice(&dscale.to_be_bytes());
        for digit in digits {
            bytes.extend_from_slice(&digit.to_be_bytes());
        }
        bytes
    }

    #[test]
    fn numeric_binary_decoder_is_exact() {
        // 12345.6789 = [1, 2345, 6789], weight 1, dscale 4
        assert_eq!(
            decode_numeric_binary(&numeric_bytes(1, 0x0000, 4, &[1, 2345, 6789])).expect("numeric"),
            "12345.6789"
        );
        // -0.001 = [10], weight -1, dscale 3
        assert_eq!(
            decode_numeric_binary(&numeric_bytes(-1, 0x4000, 3, &[10])).expect("numeric"),
            "-0.001"
        );
        // 0.00001 = [1000], weight -2, dscale 5
        assert_eq!(
            decode_numeric_binary(&numeric_bytes(-2, 0x0000, 5, &[1000])).expect("numeric"),
            "0.00001"
        );
        // huge arbitrary precision integer: 1e40 = [1], weight 10, dscale 0
        assert_eq!(
            decode_numeric_binary(&numeric_bytes(10, 0x0000, 0, &[1])).expect("numeric"),
            "10000000000000000000000000000000000000000"
        );
        // 0 with scale 2
        assert_eq!(
            decode_numeric_binary(&numeric_bytes(0, 0x0000, 2, &[0])).expect("numeric"),
            "0.00"
        );
        // -12345678901234567890.123456789 -> base-10000 groups
        assert_eq!(
            decode_numeric_binary(&numeric_bytes(
                4,
                0x4000,
                9,
                &[1234, 5678, 9012, 3456, 7890, 1234, 5678, 9000]
            ))
            .expect("numeric"),
            "-12345678901234567890.123456789"
        );
        assert_eq!(
            decode_numeric_binary(&numeric_bytes(0, 0xC000, 0, &[])).expect("nan"),
            "NaN"
        );
    }

    #[test]
    fn scalar_binary_decoders_handle_edge_cases() {
        assert_eq!(
            decode_binary_value(&Type::BOOL, Some(&[1])).expect("bool"),
            CellValue::Bool(true)
        );
        assert_eq!(
            decode_binary_value(&Type::INT8, Some(&i64::MAX.to_be_bytes())).expect("int8"),
            CellValue::I64(i64::MAX.to_string())
        );
        assert_eq!(
            decode_binary_value(&Type::INT8, Some(&i64::MIN.to_be_bytes())).expect("int8"),
            CellValue::I64(i64::MIN.to_string())
        );
        assert_eq!(
            decode_binary_value(&Type::FLOAT8, Some(&f64::NAN.to_be_bytes())).expect("float8"),
            CellValue::Text("NaN".into())
        );
        assert_eq!(
            decode_binary_value(&Type::FLOAT8, Some(&f64::INFINITY.to_be_bytes())).expect("float8"),
            CellValue::Text("Infinity".into())
        );
        assert_eq!(
            decode_binary_value(&Type::BYTEA, Some(&[0xde, 0xad, 0xbe, 0xef])).expect("bytea"),
            CellValue::Bytes("3q2+7w==".into())
        );
        assert_eq!(
            decode_binary_value(
                &Type::UUID,
                Some(&[
                    0x12, 0x34, 0x56, 0x78, 0x9a, 0xbc, 0xde, 0xf0, 0x11, 0x22, 0x33, 0x44, 0x55,
                    0x66, 0x77, 0x88
                ])
            )
            .expect("uuid"),
            CellValue::Text("12345678-9abc-def0-1122-334455667788".into())
        );
        assert_eq!(
            decode_binary_value(&Type::BOOL, None).expect("null"),
            CellValue::Null
        );
    }

    #[test]
    fn explain_json_oid_decodes_in_binary_and_text_modes() {
        let plan = r#"[{"Plan":{"Node Type":"Seq Scan","Plan Rows":1}}]"#;
        assert_eq!(Type::JSON.oid(), 114);
        assert!(supports_binary(&Type::JSON));
        assert_eq!(
            decode_binary_value(&Type::JSON, Some(plan.as_bytes())).expect("json binary"),
            CellValue::Json(plan.to_owned())
        );
        assert_eq!(
            decode_text_value(&Type::JSON, Some(plan)),
            CellValue::Json(plan.to_owned())
        );
        assert_eq!(
            decode_binary_value(&Type::JSON, None).expect("json null binary"),
            CellValue::Null
        );
        assert_eq!(decode_text_value(&Type::JSON, None), CellValue::Null);
    }

    #[test]
    fn text_fallback_decodes_known_and_unknown_types() {
        assert_eq!(
            decode_text_value(&Type::INT8, Some("9223372036854775807")),
            CellValue::I64("9223372036854775807".into())
        );
        assert_eq!(
            decode_text_value(&Type::NUMERIC, Some("12345678901234567890.0001")),
            CellValue::Text("12345678901234567890.0001".into())
        );
        assert_eq!(
            decode_text_value(&Type::FLOAT8, Some("Infinity")),
            CellValue::Text("Infinity".into())
        );
        assert_eq!(
            decode_text_value(&Type::JSONB, Some(r#"{"a":1}"#)),
            CellValue::Json(r#"{"a":1}"#.into())
        );
        assert_eq!(
            decode_text_value(&Type::BYTEA, Some("\\xdeadbeef")),
            CellValue::Bytes("3q2+7w==".into())
        );
        let unknown = Type::new(
            "citext".to_owned(),
            99_999,
            Kind::Simple,
            "public".to_owned(),
        );
        assert_eq!(
            decode_text_value(&unknown, Some("MixedCase")),
            CellValue::Text("MixedCase".into())
        );
    }

    #[test]
    fn date_and_timestamp_binary_decoders_format_iso_like_text() {
        // 2024-01-02 = 8767 days after 2000-01-01
        let date_days: i32 = 8_767;
        assert_eq!(
            decode_binary_value(&Type::DATE, Some(&date_days.to_be_bytes())).expect("date"),
            CellValue::Text("2024-01-02".into())
        );
        let day_micros: i64 = (8_767 * 86_400 + 3 * 3600 + 4 * 60 + 5) * 1_000_000;
        assert_eq!(
            decode_binary_value(&Type::TIMESTAMP, Some(&day_micros.to_be_bytes()))
                .expect("timestamp"),
            CellValue::Text("2024-01-02 03:04:05".into())
        );
        assert_eq!(
            decode_binary_value(&Type::TIMESTAMPTZ, Some(&day_micros.to_be_bytes()))
                .expect("timestamptz"),
            CellValue::Text("2024-01-02 03:04:05+00".into())
        );
    }

    fn expected_numeric(digits: &[u16], weight: i16, negative: bool, dscale: i16) -> String {
        let any_nonzero = digits.iter().any(|&digit| digit != 0);
        let weight = i32::from(weight);
        let ndigits = i32::try_from(digits.len()).expect("test digit count");
        let min_exponent = if digits.is_empty() {
            0
        } else {
            weight - (ndigits - 1)
        };
        let base_scale = u32::try_from((-4 * min_exponent).max(0)).expect("base scale");
        let mut abs_scaled_common = 0u128;
        for (index, &digit) in digits.iter().enumerate() {
            let exponent = weight - i32::try_from(index).expect("digit index");
            let power = u32::try_from(4 * exponent + i32::try_from(base_scale).expect("scale"))
                .expect("non-negative power");
            abs_scaled_common += u128::from(digit) * 10u128.pow(power);
        }
        let dscale_u = u32::try_from(dscale).expect("dscale");
        let abs_scaled = if dscale_u >= base_scale {
            abs_scaled_common * 10u128.pow(dscale_u - base_scale)
        } else {
            abs_scaled_common / 10u128.pow(base_scale - dscale_u)
        };
        let mut magnitude = abs_scaled.to_string();
        if dscale > 0 {
            let scale = usize::try_from(dscale).expect("dscale");
            if magnitude.len() <= scale {
                magnitude = format!("{}{}", "0".repeat(scale + 1 - magnitude.len()), magnitude);
            }
            let split = magnitude.len() - scale;
            magnitude.insert(split, '.');
        }
        if negative && any_nonzero {
            format!("-{magnitude}")
        } else {
            magnitude
        }
    }

    proptest! {
        #[test]
        fn numeric_decoder_never_panics_on_arbitrary_bytes(
            raw in prop::collection::vec(any::<u8>(), 0..96)
        ) {
            let _ = decode_numeric_binary(&raw);
        }

        #[test]
        fn numeric_decoder_formats_generated_payloads_exactly(
            digits in prop::collection::vec(0u16..10_000, 0..=5),
            weight in -1i16..=4,
            negative in any::<bool>(),
            dscale in 0i16..=10,
        ) {
            let sign = if negative { 0x4000 } else { 0x0000 };
            let raw = numeric_bytes(weight, sign, dscale, &digits);
            let decoded = decode_numeric_binary(&raw)
                .map_err(|error| TestCaseError::fail(format!("valid numeric rejected: {error}")))?;
            let expected = expected_numeric(&digits, weight, negative, dscale);
            prop_assert_eq!(decoded.as_str(), expected.as_str());

            let any_nonzero = digits.iter().any(|&digit| digit != 0);
            prop_assert_eq!(decoded.starts_with('-'), negative && any_nonzero);
            match decoded.split_once('.') {
                Some((_, fraction)) => prop_assert_eq!(fraction.len(), usize::try_from(dscale).expect("dscale")),
                None => prop_assert_eq!(dscale, 0),
            }
        }
    }
}
