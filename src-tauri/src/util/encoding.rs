//! Encoding helpers: RFC 4648 base64 and finite-float guards.

const BASE64_ALPHABET: &[u8; 64] =
    b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/// Encodes bytes as standard padded base64 (RFC 4648).
pub fn base64_encode(bytes: &[u8]) -> String {
    if bytes.is_empty() {
        return String::new();
    }

    let mut output = String::with_capacity(bytes.len().div_ceil(3) * 4);
    let mut index = 0usize;
    while index + 3 <= bytes.len() {
        let n = (u32::from(bytes[index]) << 16)
            | (u32::from(bytes[index + 1]) << 8)
            | u32::from(bytes[index + 2]);
        output.push(BASE64_ALPHABET[((n >> 18) & 0x3f) as usize] as char);
        output.push(BASE64_ALPHABET[((n >> 12) & 0x3f) as usize] as char);
        output.push(BASE64_ALPHABET[((n >> 6) & 0x3f) as usize] as char);
        output.push(BASE64_ALPHABET[(n & 0x3f) as usize] as char);
        index += 3;
    }

    match &bytes[index..] {
        [first] => {
            let n = u32::from(*first) << 16;
            output.push(BASE64_ALPHABET[((n >> 18) & 0x3f) as usize] as char);
            output.push(BASE64_ALPHABET[((n >> 12) & 0x3f) as usize] as char);
            output.push('=');
            output.push('=');
        }
        [first, second] => {
            let n = (u32::from(*first) << 16) | (u32::from(*second) << 8);
            output.push(BASE64_ALPHABET[((n >> 18) & 0x3f) as usize] as char);
            output.push(BASE64_ALPHABET[((n >> 12) & 0x3f) as usize] as char);
            output.push(BASE64_ALPHABET[((n >> 6) & 0x3f) as usize] as char);
            output.push('=');
        }
        [] => {}
        _ => unreachable!("chunks_exact remainder has at most two bytes"),
    }

    output
}

/// Decodes standard padded base64 (RFC 4648) into bytes.
///
/// Rejects invalid characters and malformed padding.
pub fn base64_decode(input: &str) -> Result<Vec<u8>, String> {
    let bytes = input.as_bytes();
    if bytes.is_empty() {
        return Ok(Vec::new());
    }
    if !bytes.len().is_multiple_of(4) {
        return Err("Base64 input length must be a multiple of 4.".to_owned());
    }

    let mut output = Vec::with_capacity(bytes.len() / 4 * 3);
    let (chunks, remainder) = bytes.as_chunks::<4>();
    debug_assert!(remainder.is_empty());
    for (chunk_index, chunk) in chunks.iter().enumerate() {
        let last = chunk_index + 1 == chunks.len();
        let pad_count = if last {
            usize::from(chunk[2] == b'=') + usize::from(chunk[3] == b'=')
        } else {
            0
        };
        if pad_count > 0 && !last {
            return Err("Base64 padding is only allowed in the final group.".to_owned());
        }
        if chunk[0] == b'=' || chunk[1] == b'=' {
            return Err("Base64 padding is not allowed in the first two positions.".to_owned());
        }
        if pad_count == 2 && chunk[2] != b'=' {
            return Err("Base64 padding is malformed.".to_owned());
        }
        if pad_count == 1 && chunk[3] != b'=' {
            return Err("Base64 padding is malformed.".to_owned());
        }

        let a = base64_value(chunk[0])?;
        let b = base64_value(chunk[1])?;
        let c = if chunk[2] == b'=' {
            0
        } else {
            base64_value(chunk[2])?
        };
        let d = if chunk[3] == b'=' {
            0
        } else {
            base64_value(chunk[3])?
        };

        let n = (u32::from(a) << 18) | (u32::from(b) << 12) | (u32::from(c) << 6) | u32::from(d);
        output.push(((n >> 16) & 0xff) as u8);
        if pad_count < 2 {
            output.push(((n >> 8) & 0xff) as u8);
        }
        if pad_count == 0 {
            output.push((n & 0xff) as u8);
        }
    }
    Ok(output)
}

fn base64_value(byte: u8) -> Result<u8, String> {
    match byte {
        b'A'..=b'Z' => Ok(byte - b'A'),
        b'a'..=b'z' => Ok(byte - b'a' + 26),
        b'0'..=b'9' => Ok(byte - b'0' + 52),
        b'+' => Ok(62),
        b'/' => Ok(63),
        _ => Err(format!("Invalid base64 character '{}'.", byte as char)),
    }
}

/// Returns a finite f64 or None. Non-finite values are encoded as text by
/// `CellValue::from_f64`.
pub fn finite_f64(value: f64) -> Option<f64> {
    value.is_finite().then_some(value)
}

#[cfg(test)]
mod tests {
    use super::{base64_decode, base64_encode, finite_f64};
    use proptest::prelude::*;

    #[test]
    fn base64_encoding_matches_rfc4648_vectors() {
        assert_eq!(base64_encode(b""), "");
        assert_eq!(base64_encode(b"f"), "Zg==");
        assert_eq!(base64_encode(b"fo"), "Zm8=");
        assert_eq!(base64_encode(b"foo"), "Zm9v");
        assert_eq!(base64_encode(b"foob"), "Zm9vYg==");
        assert_eq!(base64_encode(b"fooba"), "Zm9vYmE=");
        assert_eq!(base64_encode(b"foobar"), "Zm9vYmFy");
        assert_eq!(base64_encode(&[0xde, 0xad, 0xbe, 0xef]), "3q2+7w==");
    }

    #[test]
    fn base64_decode_round_trips_and_rejects_invalid_input() {
        for bytes in [
            &b""[..],
            &b"f"[..],
            &b"fo"[..],
            &b"foo"[..],
            &b"foobar"[..],
            &[0xde, 0xad, 0xbe, 0xef][..],
        ] {
            let encoded = base64_encode(bytes);
            assert_eq!(base64_decode(&encoded).expect("decode"), bytes);
        }
        assert!(base64_decode("abc").is_err());
        assert!(base64_decode("****").is_err());
        assert!(base64_decode("A===").is_err());
        assert!(base64_decode("Zm=8").is_err());
    }

    proptest! {
        #[test]
        fn base64_round_trips_arbitrary_bytes(bytes in prop::collection::vec(any::<u8>(), 0..512)) {
            let encoded = base64_encode(&bytes);
            prop_assert_eq!(encoded.len() % 4, 0);
            prop_assert!(
                encoded
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/' | b'='))
            );
            let decoded = base64_decode(&encoded)
                .map_err(TestCaseError::fail)?;
            prop_assert_eq!(decoded, bytes);
        }

        #[test]
        fn base64_decode_never_panics_on_arbitrary_text(text in any::<String>()) {
            let _ = base64_decode(&text);
        }

        #[test]
        fn finite_f64_guard_filters_non_finite_bits(bits in any::<u64>()) {
            let value = f64::from_bits(bits);
            match finite_f64(value) {
                Some(finite) => {
                    prop_assert!(value.is_finite());
                    prop_assert_eq!(finite.to_bits(), value.to_bits());
                }
                None => prop_assert!(!value.is_finite()),
            }
        }
    }
}
