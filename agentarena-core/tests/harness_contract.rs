//! The harness-name contract with `packages/schema`.
//!
//! A harness name used to be a closed enum on both sides, so a third-party
//! adapter posting `"claude-code"` was rewritten to `"unknown"` by
//! `readableTrace` and refused outright by `POST /api/runs` on this server. The
//! field that says which harness wrote a trace was the one field an unfamiliar
//! harness could not use. These tests mirror the harness cases in
//! `packages/schema/test/tree.test.ts`, so the two implementations keep agreeing
//! about what a valid name is.

use agentarena_core::model::{Harness, Trace, TraceSource};

fn trace_with_harness(json: &str) -> Trace {
    let value: serde_json::Value = serde_json::from_str(json).expect("fixture parses");
    serde_json::from_value(value).expect("a trace with this harness is accepted")
}

fn minimal_trace(id: &str, source: serde_json::Value) -> serde_json::Value {
    serde_json::json!({
        "id": id,
        "name": "session",
        "startedAt": 1000,
        "endedAt": 2000,
        "source": source,
        "spans": [{
            "id": "s1",
            "traceId": id,
            "parentId": null,
            "kind": "agent",
            "name": "root",
            "start": 1000,
            "end": 2000,
            "status": "ok"
        }],
        "totals": {
            "spanCount": 1, "llmCalls": 0, "toolCalls": 0, "errors": 0,
            "inputTokens": 0, "outputTokens": 0, "totalTokens": 0,
            "cost": 0, "durationMs": 1000, "busyMs": 0
        }
    })
}

#[test]
fn a_harness_name_the_build_has_never_heard_of_is_accepted_and_preserved() {
    // The whole point of opening the enum: `claude-code` is a real adapter in
    // this repo, and its traces must not be refused or relabelled.
    let trace = trace_with_harness(&minimal_trace("t1", serde_json::json!({ "harness": "claude-code" })).to_string());
    assert_eq!(trace.source.harness.as_str(), "claude-code");
    // The name is recognised but that is not what makes it acceptable: a name
    // added by a future adapter works here without a change to this crate.
    let future = trace_with_harness(&minimal_trace("t1", serde_json::json!({ "harness": "cursor" })).to_string());
    assert_eq!(future.source.harness.as_str(), "cursor");
    assert!(!Harness::KNOWN.contains(&future.source.harness.as_str()));
}

#[test]
fn every_known_name_round_trips_through_json() {
    for name in ["pi", "arena", "otel", "claude-code", "unknown"] {
        let trace = trace_with_harness(&minimal_trace("t1", serde_json::json!({ "harness": name })).to_string());
        assert_eq!(trace.source.harness.as_str(), name, "known name {name}");

        let written = serde_json::to_value(&trace).expect("serializes");
        assert_eq!(written["source"]["harness"], name, "{name} is written back as given");
    }
}

#[test]
fn a_name_that_is_not_a_label_becomes_unknown_instead_of_failing_the_trace() {
    // A bad label must not cost a session its spans: the node server stores
    // these, so refusing them here would be a parity break as well as a data
    // loss. Each case is one the TypeScript `isHarnessName` also rejects.
    for bad in ["", " padded", "two words", "tab\there", "nul\u{0}byte"] {
        let trace = trace_with_harness(&minimal_trace("t1", serde_json::json!({ "harness": bad })).to_string());
        assert_eq!(trace.source.harness.as_str(), "unknown", "{bad:?}");
    }
    let long = "x".repeat(65);
    let trace = trace_with_harness(&minimal_trace("t1", serde_json::json!({ "harness": long })).to_string());
    assert_eq!(trace.source.harness.as_str(), "unknown", "65 characters");
}

#[test]
fn the_name_rules_are_the_same_in_both_languages() {
    // Spelled out rather than generated, because these are the values the two
    // suites share; a change here must be a change in `isHarnessName` too.
    assert!(Harness::is_valid_name("pi"));
    assert!(Harness::is_valid_name("claude-code"));
    assert!(Harness::is_valid_name("cursor"));
    assert!(Harness::is_valid_name("gemini-cli"));
    assert!(Harness::is_valid_name("a.b:c-d"));
    assert!(Harness::is_valid_name(&"x".repeat(64)));
    assert!(!Harness::is_valid_name(""));
    assert!(!Harness::is_valid_name(" padded"));
    assert!(!Harness::is_valid_name("padded "));
    assert!(!Harness::is_valid_name("two words"));
    assert!(!Harness::is_valid_name("tab\there"));
    assert!(!Harness::is_valid_name(&"x".repeat(65)));
}

#[test]
fn a_summary_row_carries_the_name_verbatim() {
    // The sidebar prints this string, so it must be the trace's own name and not
    // a lookup that silently falls back for anything unfamiliar.
    let trace = trace_with_harness(&minimal_trace("t1", serde_json::json!({ "harness": "claude-code" })).to_string());
    assert_eq!(trace.summary().harness, "claude-code");
}

#[test]
fn a_source_with_no_harness_defaults_to_unknown() {
    let trace = trace_with_harness(&minimal_trace("t1", serde_json::json!({ "file": "/tmp/a.jsonl" })).to_string());
    assert_eq!(trace.source.harness.as_str(), "unknown");
    assert_eq!(trace.source.file.as_deref(), Some("/tmp/a.jsonl"));
}

#[test]
fn the_constructors_still_spell_the_names_the_adapters_use() {
    // `adapt.rs` and `serve.rs` build sources with these, so a typo here would
    // quietly relabel a whole harness's traces.
    assert_eq!(Harness::pi().as_str(), "pi");
    assert_eq!(Harness::arena().as_str(), "arena");
    assert_eq!(Harness::otel().as_str(), "otel");
    assert_eq!(Harness::unknown().as_str(), "unknown");
    assert_eq!(TraceSource::default().harness.as_str(), "unknown");
}
