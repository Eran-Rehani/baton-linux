use std::collections::HashSet;
use std::sync::OnceLock;

/// Shared by the core and the interface. Calls that do something: they carry a key and are done only once,
/// also when the connection breaks and the client sends them again.
/// Mirrors core/calls.ts
static CALL_LIST: &[&str] = &[
    "send", "start", "answer", "interrupt", "configure", "release", "unqueue", "branch", "takeover",
    "handoff", "crosscheck", "sendBack", "ensemble", "synthesize", "trigger", "fireTrigger", "winner",
    "machineCancel", "connectionAdd", "connectionLogin", "connectionRemove", "projectAdd",
];

fn does_set() -> &'static HashSet<&'static str> {
    static SET: OnceLock<HashSet<&'static str>> = OnceLock::new();
    SET.get_or_init(|| CALL_LIST.iter().copied().collect())
}

/// The set of call methods that "do something". Mirrors the `DOES` set of core/calls.ts.
pub fn does() -> &'static HashSet<&'static str> {
    does_set()
}

/// After this time a client no longer sends a call again: the person has moved on, and an old instruction must not surprise them.
/// Mirrors the PATIENCE constant of core/calls.ts
pub const PATIENCE: u64 = 90_000;

/// Check whether a call method is one that "does something" (carries a key and is done only once).
/// Mirrors the `DOES.has(m.m)` usage from core/api.ts.
pub fn is_does(call: &str) -> bool {
    does().contains(&call)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn does_contains_all_expected_calls() {
        // Verify all the calls from core/calls.ts are in the set
        let expected = [
            "send", "start", "answer", "interrupt", "configure", "release", "unqueue", "branch", "takeover",
            "handoff", "crosscheck", "sendBack", "ensemble", "synthesize", "trigger", "fireTrigger", "winner",
            "machineCancel", "connectionAdd", "connectionLogin", "connectionRemove", "projectAdd",
        ];
        for call in expected {
            assert!(is_does(call), "Expected '{}' to be in DOES", call);
        }
    }

    #[test]
    fn does_excludes_other_calls() {
        // These calls should NOT be in DOES
        assert!(!is_does("unknown"));
        assert!(!is_does(""));
        assert!(!is_does("status"));
        assert!(!is_does("boot"));
    }

    #[test]
    fn patience_constant() {
        assert_eq!(PATIENCE, 90_000);
    }

    #[test]
    fn is_does_works_with_real_calls() {
        // Test that known DOES calls return true
        assert!(is_does("send"));
        assert!(is_does("answer"));
        assert!(is_does("configure"));
        assert!(is_does("projectAdd"));
        // Test that non-DOES calls return false
        assert!(!is_does("status"));
        assert!(!is_does("boot"));
    }

    #[test]
    fn does_set_has_no_duplicates_and_all_unique() {
        let set = does();
        assert_eq!(set.len(), CALL_LIST.len());
        // Every entry of CALL_LIST is present
        for call in CALL_LIST {
            assert!(set.contains(call));
        }
    }
}
