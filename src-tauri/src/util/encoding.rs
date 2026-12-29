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

/// Returns a finite f64 or None. Non-finite values are encoded as text by
/// `CellValue::from_f64`.
pub fn finite_f64(value: f64) -> Option<f64> {
    value.is_finite().then_some(value)
}

#[cfg(test)]
mod tests {
    use super::base64_encode;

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
}
