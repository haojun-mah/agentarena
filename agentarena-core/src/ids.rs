//! Deterministic ids, ported from `packages/schema/src/ids.ts`.
//!
//! The hash is FNV-1a over the parts joined by NUL, rendered base-36 and padded to
//! seven characters. It is bit-identical to the TypeScript implementation —
//! including hashing UTF-16 code units rather than bytes, which is what
//! `String.prototype.charCodeAt` does — so both frontends agree on span identity
//! when they ingest the same file.

/// Stable id derived from content, so re-ingesting the same file keeps span identity.
pub fn stable_id<S: AsRef<str>>(parts: &[S]) -> String {
    let joined = parts.iter().map(|p| p.as_ref()).collect::<Vec<_>>().join("\u{0}");
    format!("h_{:0>7}", radix36(fnv1a(&joined)))
}

fn fnv1a(input: &str) -> u32 {
    let mut hash: u32 = 0x811c_9dc5;
    for unit in input.encode_utf16() {
        hash ^= u32::from(unit);
        hash = hash.wrapping_mul(0x0100_0193);
    }
    hash
}

fn radix36(value: u32) -> String {
    const DIGITS: &[u8] = b"0123456789abcdefghijklmnopqrstuvwxyz";
    if value == 0 {
        return "0".to_string();
    }
    let mut out = Vec::new();
    let mut rest = value;
    while rest > 0 {
        out.push(DIGITS[(rest % 36) as usize]);
        rest /= 36;
    }
    out.reverse();
    String::from_utf8(out).unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ids_are_stable_and_seven_chars_of_base36() {
        let a = stable_id(&["pi_abc", "root"]);
        let b = stable_id(&["pi_abc", "root"]);
        assert_eq!(a, b);
        assert!(a.starts_with("h_"));
        assert_eq!(a.len(), 9, "prefix + 7 padded digits: {a}");
        assert_ne!(a, stable_id(&["pi_abc", "llm"]));
    }

    #[test]
    fn matches_typescript_reference_values() {
        // Cross-checked against `stableId` from packages/schema/src/ids.ts.
        assert_eq!(stable_id(&["a"]), "h_1r9wi7g");
        assert_eq!(stable_id(&["pi_sess-1", "root"]), "h_19v8vtp");
        assert_eq!(
            stable_id(&["pi_01a255fd-c997-71ec-b6e5-fdc527ce6e3d", "root"]),
            "h_0ecytzq"
        );
    }
}
