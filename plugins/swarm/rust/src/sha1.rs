use sha1::{Digest, Sha1};

pub fn digest(bytes: &[u8]) -> [u8; 20] {
    let mut h = Sha1::new();
    h.update(bytes);
    h.finalize().into()
}

pub fn hex_slices(parts: &[&[u8]]) -> String {
    let mut h = Sha1::new();
    for part in parts {
        h.update(part);
    }
    let mut out = String::with_capacity(40);
    for b in h.finalize() {
        use std::fmt::Write;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

pub fn hex(bytes: &[u8]) -> String {
    hex_slices(&[bytes])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matches_rfc3174_abc() {
        assert_eq!(hex(b"abc"), "a9993e364706816aba3e25717850c26c9cd0d89d");
    }
}
