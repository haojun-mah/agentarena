//! Port of `packages/pi-trace/test/adapt.test.ts`.
//!
//! Same fixture, same assertions, same order: this file is the contract that says
//! the Rust adapter and the TypeScript adapter agree about a session file.

use agentarena_core::adapt::{adapt_session, parse_session_text, AdapterOptions, RawSession};
use agentarena_core::model::{Span, SpanKind, Trace};
use agentarena_core::tree::{build_forest, flatten_forest};

fn header() -> serde_json::Value {
    serde_json::json!({
        "type": "session",
        "version": 3,
        "id": "sess-1",
        "timestamp": "2026-01-01T00:00:00.000Z",
        "cwd": "/home/user/code/demo"
    })
}

fn entries() -> Vec<serde_json::Value> {
    vec![
        serde_json::json!({
            "type": "model_change",
            "id": "e0",
            "parentId": null,
            "timestamp": "2026-01-01T00:00:01.000Z",
            "provider": "anthropic",
            "modelId": "claude-sonnet-4-5"
        }),
        serde_json::json!({
            "type": "message",
            "id": "e1",
            "parentId": "e0",
            "timestamp": "2026-01-01T00:00:02.000Z",
            "message": { "role": "user", "content": "Find the failing test", "timestamp": 1767225602000_i64 }
        }),
        serde_json::json!({
            "type": "message",
            "id": "e2",
            "parentId": "e1",
            "timestamp": "2026-01-01T00:00:05.000Z",
            "message": {
                "role": "assistant",
                "content": [
                    { "type": "thinking", "text": "Let me look at the tests." },
                    { "type": "text", "text": "Running the suite." },
                    { "type": "toolCall", "id": "call_1", "name": "bash", "arguments": { "command": "pnpm test" } }
                ],
                "api": "anthropic-messages",
                "provider": "anthropic",
                "model": "claude-sonnet-4-5",
                "stopReason": "toolUse",
                "usage": { "input": 1200, "output": 80, "totalTokens": 1280, "cost": { "total": 0.02 } },
                "timestamp": 1767225605000_i64
            }
        }),
        serde_json::json!({
            "type": "message",
            "id": "e3",
            "parentId": "e2",
            "timestamp": "2026-01-01T00:00:12.000Z",
            "message": {
                "role": "toolResult",
                "toolCallId": "call_1",
                "toolName": "bash",
                "content": [{ "type": "text", "text": "1 test failed" }],
                "isError": false,
                "timestamp": 1767225612000_i64
            }
        }),
        serde_json::json!({
            "type": "message",
            "id": "e4",
            "parentId": "e3",
            "timestamp": "2026-01-01T00:00:20.000Z",
            "message": {
                "role": "assistant",
                "content": [{ "type": "toolCall", "id": "call_2", "name": "read", "arguments": { "path": "src/a.test.ts" } }],
                "api": "anthropic-messages",
                "provider": "anthropic",
                "model": "claude-sonnet-4-5",
                "stopReason": "toolUse",
                "usage": { "input": 1400, "output": 40, "totalTokens": 1440 },
                "timestamp": 1767225620000_i64
            }
        }),
        serde_json::json!({
            "type": "message",
            "id": "e5",
            "parentId": "e4",
            "timestamp": "2026-01-01T00:00:24.000Z",
            "message": {
                "role": "toolResult",
                "toolCallId": "call_2",
                "toolName": "read",
                "content": [{ "type": "text", "text": "ENOENT: no such file" }],
                "isError": true,
                "nestedCalls": {
                    "calls": [{ "id": "n1", "name": "glob", "status": "ok", "durationMs": 30 }],
                    "complete": true
                },
                "timestamp": 1767225624000_i64
            }
        }),
    ]
}

fn jsonl() -> String {
    let mut lines: Vec<String> = vec![serde_json::to_string(&header()).unwrap()];
    for entry in entries() {
        lines.push(serde_json::to_string(&entry).unwrap());
    }
    lines.join("\n")
}

fn raw() -> RawSession {
    parse_session_text(&jsonl())
}

fn adapted() -> (Trace, std::collections::BTreeMap<String, u32>) {
    let out = adapt_session(&raw(), &AdapterOptions {
        file: Some("/tmp/sess-1.jsonl".to_string()),
        trace_id: None,
    });
    (out.trace, out.skipped)
}

fn at(iso: &str) -> i64 {
    chrono::DateTime::parse_from_rfc3339(iso).unwrap().timestamp_millis()
}

fn find<'a>(trace: &'a Trace, name: &str) -> Option<&'a Span> {
    trace.spans.iter().find(|s| s.name == name)
}

#[test]
fn separates_the_header_from_entries() {
    let raw = raw();
    assert_eq!(raw.header.as_ref().unwrap()["id"], "sess-1");
    assert_eq!(raw.entries.len(), 6);
    assert!(raw.bad_lines.is_empty());
}

#[test]
fn keeps_corrupt_lines_aside_instead_of_throwing() {
    let text = format!("{}\n{{not json", jsonl());
    let raw = parse_session_text(&text);
    assert_eq!(raw.bad_lines.len(), 1);
    assert_eq!(raw.bad_lines[0].line, 8, "1 header + 6 entries + the bad line");
}

#[test]
fn survives_blank_lines_and_trailing_newlines() {
    let text = format!("\n\n{}\n\n", jsonl());
    let raw = parse_session_text(&text);
    assert_eq!(raw.entries.len(), 6);
    assert!(raw.bad_lines.is_empty());
}

#[test]
fn produces_a_root_agent_span_covering_the_session() {
    let (trace, _) = adapted();
    let forest = build_forest(&trace.spans);
    let roots: Vec<_> = forest.iter().filter(|n| n.span.parent_id.is_none()).collect();
    assert_eq!(roots.len(), 1);
    let root = &roots[0].span;
    assert_eq!(root.kind, SpanKind::Agent);
    assert_eq!(root.start, at("2026-01-01T00:00:00.000Z"));
    assert_eq!(root.end, Some(at("2026-01-01T00:00:24.000Z")));
}

#[test]
fn names_the_trace_from_the_first_user_message() {
    assert_eq!(adapted().0.name, "Find the failing test");
}

#[test]
fn maps_assistant_messages_to_llm_spans_with_usage_and_model() {
    let (trace, _) = adapted();
    let llms: Vec<&Span> = trace.spans.iter().filter(|s| s.kind == SpanKind::Llm).collect();
    assert_eq!(llms.len(), 2);
    assert_eq!(llms[0].model.as_deref(), Some("claude-sonnet-4-5"));
    let usage = llms[0].usage.as_ref().unwrap();
    assert_eq!(usage.input, Some(1200));
    assert_eq!(usage.output, Some(80));
    assert_eq!(usage.total_tokens, Some(1280));
    assert!((usage.cost.unwrap() - 0.02).abs() < 1e-9);
}

#[test]
fn parents_tool_results_under_the_assistant_that_requested_them() {
    let (trace, _) = adapted();
    let read = trace
        .spans
        .iter()
        .find(|s| s.kind == SpanKind::Tool && s.name == "read")
        .expect("read span");
    let parent = trace
        .spans
        .iter()
        .find(|s| Some(&s.id) == read.parent_id.as_ref())
        .expect("parent span");
    assert_eq!(parent.kind, SpanKind::Llm);
    let has_read_call = parent
        .content
        .as_ref()
        .map(|blocks| {
            blocks.iter().any(|b| {
                matches!(b, agentarena_core::SpanContent::ToolCall { name, .. } if name == "read")
            })
        })
        .unwrap_or(false);
    assert!(has_read_call);
}

/// The fixture predates `message.durationMs` on tool results, so this is the
/// fallback path: with no declared duration the span runs from the owning
/// message's request instant to the result. Real traffic carries the field (see
/// `places_a_tool_span_by_its_declared_duration`), and there this 7 s width is
/// exactly the bug -- it is the model's 5 s of generation plus a 40 ms tool.
#[test]
fn computes_real_tool_durations_from_request_to_result() {
    let (trace, _) = adapted();
    let bash = find(&trace, "bash").expect("bash span");
    assert_eq!(bash.start, 1767225605000);
    assert_eq!(bash.end, Some(1767225612000));
    assert_eq!(bash.end.unwrap() - bash.start, 7000);
    assert_eq!(bash.attributes.as_ref().unwrap().get("durationMs"), None);
}

/// Shaped like a real session: the model generates for 5 s, its tool call runs
/// for 40 ms. Measured on recorded traffic, 1,019 of 1,019 tool spans overlapped
/// their llm parent and the median tool read 5,695 ms for a 51 ms tool, because
/// the start was the request instant. Must match the TypeScript test of the same
/// name in `packages/pi-trace/test/adapt.test.ts`.
#[test]
fn places_a_tool_span_by_its_declared_duration() {
    let realtime = RawSession {
        header: Some(header()),
        entries: vec![
            serde_json::json!({
                "type": "message", "id": "r1", "parentId": null,
                "timestamp": "2026-01-01T00:00:02.000Z",
                "message": { "role": "user", "content": "run the tests", "timestamp": 1767225602000_i64 }
            }),
            serde_json::json!({
                "type": "message", "id": "r2", "parentId": "r1",
                "timestamp": "2026-01-01T00:00:07.000Z",
                "message": {
                    "role": "assistant",
                    "content": [{ "type": "toolCall", "id": "c1", "name": "bash",
                                  "arguments": { "command": "pnpm test" } }],
                    "api": "anthropic-messages", "provider": "anthropic",
                    "model": "claude-sonnet-4-5", "stopReason": "toolUse",
                    "usage": { "input": 900, "output": 50, "totalTokens": 950 },
                    "timestamp": 1767225602000_i64, "durationMs": 5000
                }
            }),
            serde_json::json!({
                "type": "message", "id": "r3", "parentId": "r2",
                "timestamp": "2026-01-01T00:00:07.040Z",
                "message": {
                    "role": "toolResult", "toolCallId": "c1", "toolName": "bash",
                    "content": [{ "type": "text", "text": "all tests pass" }],
                    "isError": false, "timestamp": 1767225607040_i64, "durationMs": 40
                }
            }),
        ],
        bad_lines: Vec::new(),
    };
    let trace = adapt_session(&realtime, &AdapterOptions { file: None, trace_id: None }).trace;
    let tool = find(&trace, "bash").expect("tool span");
    let llm = trace
        .spans
        .iter()
        .find(|s| s.kind == SpanKind::Llm)
        .expect("llm span");

    // The tool is as wide as the tool ran, and its declared duration is kept.
    assert_eq!(tool.end.unwrap() - tool.start, 40);
    assert_eq!(
        tool.attributes.as_ref().unwrap().get("durationMs"),
        Some(&serde_json::json!(40))
    );
    // It sits inside its llm parent, which keeps its own 5 s width.
    let overlap = llm.end.unwrap().min(tool.end.unwrap()) - llm.start.max(tool.start);
    assert!(overlap <= 0, "tool overlaps its llm parent by {overlap}ms");
    assert_eq!(llm.end.unwrap() - llm.start, 5000);
}

#[test]
fn carries_tool_arguments_onto_the_tool_span() {
    let (trace, _) = adapted();
    let bash = find(&trace, "bash").unwrap();
    let input = bash.attributes.as_ref().unwrap().get("input").unwrap();
    assert_eq!(input, &serde_json::json!({ "command": "pnpm test" }));
}

#[test]
fn marks_failed_tools_as_errors_with_a_message() {
    let (trace, _) = adapted();
    let read = find(&trace, "read").unwrap();
    assert_eq!(read.status, agentarena_core::model::SpanStatus::Error);
    assert!(read.error_message.as_deref().unwrap_or("").contains("ENOENT"));
}

#[test]
fn nests_subagent_calls_under_their_tool_span() {
    let (trace, _) = adapted();
    let glob = find(&trace, "glob").expect("glob span");
    assert_eq!(
        glob.attributes.as_ref().unwrap().get("nested"),
        Some(&serde_json::json!(true))
    );
    assert_eq!(glob.end.unwrap() - glob.start, 30);
}

#[test]
fn creates_thinking_spans_as_children_of_the_llm_span() {
    let (trace, _) = adapted();
    let thinking: Vec<&Span> =
        trace.spans.iter().filter(|s| s.kind == SpanKind::Thinking).collect();
    assert_eq!(thinking.len(), 1);
    let parent = trace
        .spans
        .iter()
        .find(|s| Some(&s.id) == thinking[0].parent_id.as_ref())
        .unwrap();
    assert_eq!(parent.kind, SpanKind::Llm);
}

#[test]
fn recovers_real_llm_latency_from_the_parent_message_timestamp() {
    let (trace, _) = adapted();
    let llms: Vec<&Span> = trace.spans.iter().filter(|s| s.kind == SpanKind::Llm).collect();
    // First llm span: user message at :02 -> assistant response at :05.
    assert_eq!(llms[0].start, at("2026-01-01T00:00:02.000Z"));
    assert_eq!(llms[0].end.unwrap() - llms[0].start, 3000);
    assert_eq!(
        llms[0].attributes.as_ref().unwrap().get("durationMs"),
        Some(&serde_json::json!(3000))
    );
}

#[test]
fn does_not_overlap_llm_spans_with_their_tool_children() {
    let (trace, _) = adapted();
    for llm in trace.spans.iter().filter(|s| s.kind == SpanKind::Llm) {
        for tool in trace
            .spans
            .iter()
            .filter(|s| s.kind == SpanKind::Tool && s.status != agentarena_core::model::SpanStatus::Running)
        {
            let (Some(llm_end), Some(tool_end)) = (llm.end, tool.end) else {
                continue;
            };
            let overlap = llm_end.min(tool_end) - llm.start.max(tool.start);
            assert!(overlap <= 0, "llm {} overlaps tool {}", llm.id, tool.id);
        }
    }
}

#[test]
fn measures_llm_latency_from_the_parents_completion_not_its_creation() {
    // Regression guard: session files store message.timestamp at request time for
    // assistant messages, so using it as the span end (or the parent's message
    // timestamp as the start) silently collapses LLM spans to write skew.
    let (trace, _) = adapted();
    let llm = trace.spans.iter().find(|s| s.kind == SpanKind::Llm).unwrap();
    assert!(llm.end.unwrap() - llm.start > 1000);
}

#[test]
fn rolls_up_totals() {
    let (trace, _) = adapted();
    assert_eq!(trace.totals.llm_calls, 2);
    assert_eq!(trace.totals.tool_calls, 3, "2 results + 1 nested call");
    assert_eq!(trace.totals.errors, 1);
    assert_eq!(trace.totals.total_tokens, 1280 + 1440);
    assert!((trace.totals.cost - 0.02).abs() < 1e-9);
    assert_eq!(trace.totals.duration_ms, 24000);
}

#[test]
fn reports_no_structural_issues_for_a_well_formed_session() {
    let (trace, _) = adapted();
    assert_eq!(trace.issues, vec![]);
}

#[test]
fn keeps_model_change_spans() {
    let (trace, skipped) = adapted();
    assert!(trace.spans.iter().any(|s| s.name.starts_with("model ·")));
    assert!(!skipped.contains_key("session_info"));
}

#[test]
fn handles_a_session_with_no_messages() {
    let text = serde_json::to_string(&header()).unwrap();
    let trace = adapt_session(&parse_session_text(&text), &AdapterOptions::default()).trace;
    assert_eq!(trace.spans.len(), 1);
    assert_eq!(trace.spans[0].kind, SpanKind::Agent);
    assert!(!trace
        .issues
        .iter()
        .any(|i| i.code == agentarena_core::model::TraceIssueCode::EmptyTrace));
}

#[test]
fn chains_v1_entries_linearly_when_parent_ids_are_absent() {
    let mut v1_header = header();
    v1_header["version"] = serde_json::json!(1);
    let mut lines = vec![serde_json::to_string(&v1_header).unwrap()];
    for entry in entries() {
        let mut entry = entry;
        entry.as_object_mut().unwrap().remove("parentId");
        lines.push(serde_json::to_string(&entry).unwrap());
    }
    let trace = adapt_session(
        &parse_session_text(&lines.join("\n")),
        &AdapterOptions::default(),
    )
    .trace;
    let forest = build_forest(&trace.spans);
    let flat = flatten_forest(&forest);
    assert!(flat.len() > 3);
    let roots: Vec<_> = trace.spans.iter().filter(|s| s.parent_id.is_none()).collect();
    assert_eq!(roots.len(), 1);
}

#[test]
fn records_an_issue_when_an_entry_points_at_an_unknown_parent() {
    let mut broken = entries()[1].clone();
    broken["parentId"] = serde_json::json!("ghost");
    let lines = [
        serde_json::to_string(&header()).unwrap(),
        serde_json::to_string(&broken).unwrap(),
    ]
    .join("\n");
    let trace = adapt_session(&parse_session_text(&lines), &AdapterOptions::default()).trace;
    assert!(trace
        .issues
        .iter()
        .any(|i| i.code == agentarena_core::model::TraceIssueCode::OrphanSpan));
}
