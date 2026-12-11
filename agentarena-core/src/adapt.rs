//! pi session JSONL → canonical trace. Port of `packages/pi-trace/src/adapt.ts`.
//!
//! Mapping rules (documented because they are judgement calls):
//!
//! - One root `agent` span covers the session.
//! - Conversation entries map 1:1 onto spans, parented by their `parentId`
//!   entry, so branches and compactions keep their real structure.
//! - An assistant message becomes an `llm` span. Its thinking blocks become
//!   child spans (they have no independent timing, so they are zero-width at
//!   the message start and carry content only).
//! - A tool result becomes a `tool` span child of the assistant message that
//!   requested it, starting at that message's timestamp. Its duration is
//!   therefore "time from response to result", which is the tool's own latency
//!   plus scheduling — never negative, because the adapter clamps it.
//! - Nested tool calls (subagents) become children of the tool span.

use std::collections::{BTreeMap, HashMap};

use chrono::{DateTime, FixedOffset};
use serde_json::{json, Map, Value};

use crate::ids::stable_id;
use crate::model::{
    Harness, Severity, Span, SpanContent, SpanKind, SpanStatus, SpanUsage, Trace, TraceIssue,
    TraceIssueCode, TraceSource,
};
use crate::tree::{compute_totals, refresh_trace, validate_spans};

pub const PI_HARNESS: &str = "pi";

const MAX_TEXT: usize = 4000;
const MAX_ATTRIBUTE_CHARS: usize = 8000;

/// A session file split into its header, its entries, and its unparseable lines.
///
/// Entries stay as raw `serde_json::Value`, exactly like `RawEntry`: the adapter
/// reads many optional, loosely-typed fields and giving each one a struct would
/// invent a schema pi does not have.
#[derive(Debug, Clone, Default)]
pub struct RawSession {
    pub header: Option<Value>,
    /// Raw entries in file order.
    pub entries: Vec<Value>,
    /// `1`-based line numbers whose JSON did not parse, and a text excerpt.
    pub bad_lines: Vec<BadLine>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct BadLine {
    pub line: usize,
    pub text: String,
}

#[derive(Debug, Clone, Default)]
pub struct AdapterOptions {
    /// Absolute path the trace came from, if any.
    pub file: Option<String>,
    /// Override the trace id (defaults to `pi_<session id>`).
    pub trace_id: Option<String>,
}

#[derive(Debug, Clone)]
pub struct AdaptedTrace {
    pub trace: Trace,
    /// Entries that produced no span, keyed by entry type, for debugging adapters.
    pub skipped: BTreeMap<String, u32>,
}

/// Split a session file into header, entries and bad lines.
pub fn parse_session_text(text: &str) -> RawSession {
    let mut out = RawSession::default();
    for (i, line) in text.split('\n').enumerate() {
        if line.trim().is_empty() {
            continue;
        }
        let parsed: Value = match serde_json::from_str(line) {
            Ok(v) => v,
            Err(_) => {
                out.bad_lines.push(BadLine { line: i + 1, text: clip_chars(line, 500) });
                continue;
            }
        };
        if !parsed.is_object() {
            out.bad_lines.push(BadLine { line: i + 1, text: clip_chars(line, 500) });
            continue;
        }
        let is_header = parsed.get("type").and_then(Value::as_str) == Some("session");
        if is_header && out.header.is_none() {
            out.header = Some(parsed);
            continue;
        }
        out.entries.push(parsed);
    }
    out
}

/// Convert a raw session into a trace.
pub fn adapt_session(raw: &RawSession, options: &AdapterOptions) -> AdaptedTrace {
    let mut issues: Vec<TraceIssue> = Vec::new();
    let mut skipped: BTreeMap<String, u32> = BTreeMap::new();

    let session_id = raw
        .header
        .as_ref()
        .and_then(|h| h.get("id"))
        .and_then(Value::as_str)
        .unwrap_or("unknown")
        .to_string();
    let trace_id = options.trace_id.clone().unwrap_or_else(|| format!("pi_{}", session_id));
    let started_at = raw
        .header
        .as_ref()
        .and_then(|h| h.get("timestamp"))
        .and_then(Value::as_str)
        .and_then(to_millis)
        .or_else(|| first_entry_time(&raw.entries))
        .unwrap_or_else(now_millis);

    // Raw entries are looked up by id in several places; index once.
    let mut entry_index: HashMap<&str, usize> = HashMap::new();
    for (i, entry) in raw.entries.iter().enumerate() {
        if let Some(id) = entry.get("id").and_then(Value::as_str) {
            entry_index.insert(id, i);
        }
    }

    let mut all_spans: Vec<Span> = Vec::new();
    let mut span_index: HashMap<String, usize> = HashMap::new();
    let mut entry_span_id: HashMap<String, String> = HashMap::new();
    // toolCallId -> (llm span id, the assistant message, the call arguments)
    let mut tool_call_owners: HashMap<String, (String, Value, Option<Value>)> = HashMap::new();

    let mut current_name: Option<String> = raw
        .header
        .as_ref()
        .and_then(|h| h.get("name"))
        .and_then(Value::as_str)
        .map(str::to_string);
    let mut current_model_provider: Option<String> = None;
    let mut current_model_id: Option<String> = None;
    let mut last_leaf_id: Option<String> = raw
        .entries
        .last()
        .and_then(|e| e.get("id"))
        .and_then(Value::as_str)
        .map(str::to_string);
    // Timestamp of the previous conversation message, used as an LLM latency hint.
    let mut previous_message_time: Option<i64> = None;

    // Version 1 files have no parent ids; chain them so the tree is not a star.
    // Infer from the entries too, so a missing/older header cannot silently turn a
    // tree session into a chain.
    let header_version = raw
        .header
        .as_ref()
        .and_then(|h| h.get("version"))
        .and_then(Value::as_u64)
        .unwrap_or(1);
    let has_parent_ids = raw
        .entries
        .iter()
        .any(|e| e.get("parentId").map(Value::is_string).unwrap_or(false));
    let linear = header_version < 2 && !has_parent_ids;
    let mut previous_entry_id: Option<String> = None;

    let cwd = raw
        .header
        .as_ref()
        .and_then(|h| h.get("cwd"))
        .and_then(Value::as_str)
        .map(str::to_string);

    let mut root_attrs = Map::new();
    root_attrs.insert("sessionId".into(), json!(session_id));
    if let Some(v) = raw.header.as_ref().and_then(|h| h.get("piVersion")) {
        if !v.is_null() {
            root_attrs.insert("piVersion".into(), v.clone());
        }
    }
    if let Some(v) = raw.header.as_ref().and_then(|h| h.get("version")) {
        if !v.is_null() {
            root_attrs.insert("sessionVersion".into(), v.clone());
        }
    }
    if let Some(file) = &options.file {
        root_attrs.insert("file".into(), json!(file));
    }
    root_attrs.insert("entryCount".into(), json!(raw.entries.len()));

    let root_span = Span {
        id: stable_id(&[trace_id.as_str(), "root"]),
        trace_id: trace_id.clone(),
        parent_id: None,
        kind: SpanKind::Agent,
        name: match &cwd {
            Some(cwd) => format!("session · {}", basename(cwd)),
            None => "session".to_string(),
        },
        start: started_at,
        end: None,
        status: SpanStatus::Ok,
        attributes: Some(root_attrs),
        content: None,
        usage: None,
        model: None,
        provider: None,
        tags: None,
        error_message: None,
        dropped_children: None,
    };
    push_span(&mut all_spans, &mut span_index, root_span.clone());

    for (entry_pos, entry) in raw.entries.iter().enumerate() {
        let entry_timestamp = entry_time(entry);
        let entry_id = entry.get("id").and_then(Value::as_str).map(str::to_string);
        let entry_type = entry.get("type").and_then(Value::as_str).unwrap_or("unknown");

        // Where this entry hangs in the tree, before its span exists.
        let parent_id: String = if linear {
            previous_entry_id
                .as_ref()
                .and_then(|p| entry_span_id.get(p).cloned())
                .unwrap_or_else(|| root_span.id.clone())
        } else {
            match entry.get("parentId").and_then(Value::as_str) {
                Some(parent_entry_id) => match entry_span_id.get(parent_entry_id) {
                    Some(span_id) => span_id.clone(),
                    None => {
                        issues.push(TraceIssue::new(
                            TraceIssueCode::OrphanSpan,
                            Severity::Warning,
                            format!(
                                "Entry \"{}\" references unseen parent \"{}\"",
                                entry_id.clone().unwrap_or_else(|| "?".into()),
                                parent_entry_id
                            ),
                        ));
                        root_span.id.clone()
                    }
                },
                None => root_span.id.clone(),
            }
        };

        let mut produced: Option<String> = None;

        match entry_type {
            "message" => {
                let message = entry.get("message").cloned().unwrap_or(Value::Null);
                if !message.is_object() {
                    bump(&mut skipped, "message:empty");
                } else {
                    let role = message.get("role").and_then(Value::as_str).unwrap_or("unknown");
                    if role == "system" {
                        bump(&mut skipped, "message:system");
                    } else if role == "assistant" {
                        // pi stamps an assistant message when the response lands, and the
                        // parent entry (user message / tool result) when the request went
                        // out. That gap IS the LLM latency — the only real timing that
                        // session files preserve.
                        let request_at = request_time_for(entry, &raw.entries, &entry_index)
                            .unwrap_or(entry_timestamp);
                        let span = assistant_span(AssistantArgs {
                            entry,
                            entry_pos,
                            message: &message,
                            trace_id: &trace_id,
                            parent_id: &parent_id,
                            at: entry_timestamp,
                            request_at,
                            provider: current_model_provider.clone(),
                            model: current_model_id.clone(),
                            latency_hint_ms: previous_message_time
                                .map(|prev| entry_timestamp - prev)
                                .filter(|d| *d >= 0),
                        });
                        let span_id = span.id.clone();
                        push_span(&mut all_spans, &mut span_index, span.clone());
                        register_blocks(
                            &span,
                            &message,
                            &trace_id,
                            &mut all_spans,
                            &mut tool_call_owners,
                        );
                        produced = Some(span_id);
                    } else if role == "toolResult" {
                        let tool_name = message
                            .get("toolName")
                            .and_then(Value::as_str)
                            .unwrap_or("tool")
                            .to_string();
                        let call_id = message
                            .get("toolCallId")
                            .and_then(Value::as_str)
                            .map(str::to_string);
                        let owner = call_id
                            .as_ref()
                            .and_then(|id| tool_call_owners.get(id))
                            .cloned();
                        // A toolResult carries its own `durationMs` -- the time
                        // the tool actually ran. Use it to place the start. The
                        // old fallback (the owning assistant message's request
                        // instant) made every tool span as wide as the model's
                        // generation plus the tool: on real traffic the median
                        // tool span read 5.7 s for a 51 ms tool, and all 1,019
                        // tool spans of one session overlapped their llm parent.
                        // The fallback stays for files that predate the field.
                        let declared_ms = message
                            .get("durationMs")
                            .and_then(Value::as_i64)
                            .filter(|d| *d >= 0);
                        let start_at = match declared_ms {
                            Some(duration) => entry_timestamp.saturating_sub(duration),
                            None => match &owner {
                                Some((_, owner_message, _)) => owner_message
                                    .get("timestamp")
                                    .and_then(Value::as_i64)
                                    .unwrap_or(entry_timestamp),
                                None => entry_timestamp,
                            },
                        };
                        let owner_span = owner.as_ref().map(|(span_id, _, _)| span_id.clone());
                        let is_error =
                            message.get("isError").and_then(Value::as_bool).unwrap_or(false);

                        let mut attrs = Map::new();
                        if let Some(id) = &call_id {
                            attrs.insert("toolCallId".into(), json!(id));
                        }
                        if let Some((_, _, args)) = &owner {
                            if let Some(v) = truncate_json(args.as_ref()) {
                                attrs.insert("input".into(), v);
                            }
                        }
                        if let Some(v) = summarize_details(message.get("details")) {
                            attrs.insert("resultDetails".into(), v);
                        }
                        attrs.insert(
                            "resultBytes".into(),
                            json!(byte_length_of(message.get("content"))),
                        );
                        // Keep the declared duration next to the derived width so
                        // a reader can tell a measured span from an estimated one.
                        if let Some(duration) = declared_ms {
                            attrs.insert("durationMs".into(), json!(duration));
                        }

                        let span = Span {
                            id: span_id_for(entry, &trace_id, "tool", Some(entry_pos)),
                            trace_id: trace_id.clone(),
                            parent_id: Some(owner_span.unwrap_or_else(|| parent_id.clone())),
                            kind: SpanKind::Tool,
                            name: tool_name,
                            start: clamp_start(start_at, entry_timestamp),
                            end: Some(entry_timestamp),
                            status: if is_error { SpanStatus::Error } else { SpanStatus::Ok },
                            attributes: Some(attrs),
                            content: Some(to_content(message.get("content"))),
                            usage: None,
                            model: None,
                            provider: None,
                            tags: None,
                            error_message: if is_error {
                                Some(
                                    first_text(message.get("content"))
                                        .map(|t| clip_chars(&t, 500))
                                        .unwrap_or_else(|| "tool failed".to_string()),
                                )
                            } else {
                                None
                            },
                            dropped_children: None,
                        };
                        let span_id = span.id.clone();
                        push_span(&mut all_spans, &mut span_index, span.clone());
                        add_nested_calls(&span, &message, &trace_id, &mut all_spans);
                        produced = Some(span_id);
                    } else if role == "bashExecution" {
                        let exit_code = message.get("exitCode").and_then(Value::as_i64);
                        let cancelled = message
                            .get("cancelled")
                            .and_then(Value::as_bool)
                            .unwrap_or(false);
                        let status = if cancelled {
                            SpanStatus::Cancelled
                        } else if exit_code.unwrap_or(0) == 0 {
                            SpanStatus::Ok
                        } else {
                            SpanStatus::Error
                        };
                        let mut attrs = Map::new();
                        attrs.insert(
                            "command".into(),
                            json!(truncate_text(
                                message.get("command").and_then(Value::as_str).unwrap_or(""),
                                2000
                            )),
                        );
                        if let Some(v) = message.get("exitCode") {
                            if !v.is_null() {
                                attrs.insert("exitCode".into(), v.clone());
                            }
                        }
                        if let Some(v) = message.get("truncated") {
                            if !v.is_null() {
                                attrs.insert("truncated".into(), v.clone());
                            }
                        }
                        attrs.insert("origin".into(), json!("user-bash"));
                        let output = message.get("output").and_then(Value::as_str).unwrap_or("");
                        let content = if output.is_empty() {
                            Some(Vec::new())
                        } else {
                            Some(vec![SpanContent::Text {
                                text: truncate_text(output, MAX_TEXT),
                            }])
                        };
                        let span = Span {
                            id: span_id_for(entry, &trace_id, "bash", Some(entry_pos)),
                            trace_id: trace_id.clone(),
                            parent_id: Some(parent_id.clone()),
                            kind: SpanKind::Tool,
                            name: "bash (user)".to_string(),
                            start: entry_timestamp,
                            end: Some(entry_timestamp),
                            status,
                            attributes: Some(attrs),
                            content,
                            usage: None,
                            model: None,
                            provider: None,
                            tags: None,
                            error_message: None,
                            dropped_children: None,
                        };
                        let span_id = span.id.clone();
                        push_span(&mut all_spans, &mut span_index, span);
                        produced = Some(span_id);
                    } else {
                        // user, custom, compactionSummary, branchSummary: message spans.
                        let label = match role {
                            "user" => "user".to_string(),
                            "custom" => format!(
                                "custom · {}",
                                message
                                    .get("customType")
                                    .and_then(Value::as_str)
                                    .unwrap_or("unknown")
                            ),
                            "compactionSummary" => "compaction summary".to_string(),
                            "branchSummary" => "branch summary".to_string(),
                            other => other.to_string(),
                        };
                        let summary_role =
                            role == "compactionSummary" || role == "branchSummary";
                        let content = if summary_role {
                            Some(vec![SpanContent::Text {
                                text: truncate_text(
                                    message.get("summary").and_then(Value::as_str).unwrap_or(""),
                                    MAX_TEXT,
                                ),
                            }])
                        } else {
                            Some(to_content(message.get("content")))
                        };
                        let mut attrs = Map::new();
                        attrs.insert("role".into(), json!(role));
                        if let Some(v) = message.get("customType") {
                            if !v.is_null() {
                                attrs.insert("customType".into(), v.clone());
                            }
                        }
                        let tags = message
                            .get("tokensBefore")
                            .and_then(Value::as_i64)
                            .map(|t| vec![format!("tokens:{}", t)]);
                        let span = Span {
                            id: span_id_for(entry, &trace_id, "msg", Some(entry_pos)),
                            trace_id: trace_id.clone(),
                            parent_id: Some(parent_id.clone()),
                            kind: SpanKind::Message,
                            name: label,
                            start: entry_timestamp,
                            end: Some(entry_timestamp),
                            status: SpanStatus::Ok,
                            attributes: Some(attrs),
                            content,
                            usage: None,
                            model: None,
                            provider: None,
                            tags,
                            error_message: None,
                            dropped_children: None,
                        };
                        let span_id = span.id.clone();
                        push_span(&mut all_spans, &mut span_index, span);
                        previous_message_time = Some(entry_timestamp);
                        produced = Some(span_id);
                    }
                }
            }

            "compaction" => {
                let mut attrs = Map::new();
                for key in ["firstKeptEntryId", "tokensBefore", "fromHook"] {
                    if let Some(v) = entry.get(key) {
                        if !v.is_null() {
                            attrs.insert(key.to_string(), v.clone());
                        }
                    }
                }
                attrs.insert(
                    "summary".into(),
                    json!(truncate_text(
                        entry.get("summary").and_then(Value::as_str).unwrap_or(""),
                        MAX_TEXT
                    )),
                );
                let span = Span {
                    id: span_id_for(entry, &trace_id, "compact", Some(entry_pos)),
                    trace_id: trace_id.clone(),
                    parent_id: Some(parent_id.clone()),
                    kind: SpanKind::Custom,
                    name: "compaction".to_string(),
                    start: entry_timestamp,
                    end: Some(entry_timestamp),
                    status: SpanStatus::Ok,
                    attributes: Some(attrs),
                    content: None,
                    usage: to_usage(entry.get("usage")),
                    model: None,
                    provider: None,
                    tags: None,
                    error_message: None,
                    dropped_children: None,
                };
                let span_id = span.id.clone();
                push_span(&mut all_spans, &mut span_index, span);
                produced = Some(span_id);
            }

            "branch_summary" => {
                let mut attrs = Map::new();
                if let Some(v) = entry.get("fromId") {
                    if !v.is_null() {
                        attrs.insert("fromId".into(), v.clone());
                    }
                }
                attrs.insert(
                    "summary".into(),
                    json!(truncate_text(
                        entry.get("summary").and_then(Value::as_str).unwrap_or(""),
                        MAX_TEXT
                    )),
                );
                let span = Span {
                    id: span_id_for(entry, &trace_id, "branch", Some(entry_pos)),
                    trace_id: trace_id.clone(),
                    parent_id: Some(parent_id.clone()),
                    kind: SpanKind::Custom,
                    name: "branch summary".to_string(),
                    start: entry_timestamp,
                    end: Some(entry_timestamp),
                    status: SpanStatus::Ok,
                    attributes: Some(attrs),
                    content: None,
                    usage: to_usage(entry.get("usage")),
                    model: None,
                    provider: None,
                    tags: None,
                    error_message: None,
                    dropped_children: None,
                };
                let span_id = span.id.clone();
                push_span(&mut all_spans, &mut span_index, span);
                produced = Some(span_id);
            }

            "model_change" => {
                current_model_provider = entry
                    .get("provider")
                    .and_then(Value::as_str)
                    .map(str::to_string);
                current_model_id = entry
                    .get("modelId")
                    .and_then(Value::as_str)
                    .map(str::to_string);
                let mut attrs = Map::new();
                for key in ["provider", "modelId"] {
                    if let Some(v) = entry.get(key) {
                        if !v.is_null() {
                            attrs.insert(key.to_string(), v.clone());
                        }
                    }
                }
                let span = Span {
                    id: span_id_for(entry, &trace_id, "model", Some(entry_pos)),
                    trace_id: trace_id.clone(),
                    parent_id: Some(parent_id.clone()),
                    kind: SpanKind::Custom,
                    name: format!(
                        "model · {}",
                        current_model_id.clone().unwrap_or_else(|| "unknown".into())
                    ),
                    start: entry_timestamp,
                    end: Some(entry_timestamp),
                    status: SpanStatus::Ok,
                    attributes: Some(attrs),
                    content: None,
                    usage: None,
                    model: None,
                    provider: None,
                    tags: None,
                    error_message: None,
                    dropped_children: None,
                };
                let span_id = span.id.clone();
                push_span(&mut all_spans, &mut span_index, span);
                produced = Some(span_id);
            }

            "thinking_level_change" => {
                let level = entry
                    .get("thinkingLevel")
                    .and_then(Value::as_str)
                    .unwrap_or("?");
                let mut attrs = Map::new();
                if let Some(v) = entry.get("thinkingLevel") {
                    if !v.is_null() {
                        attrs.insert("thinkingLevel".into(), v.clone());
                    }
                }
                let span = Span {
                    id: span_id_for(entry, &trace_id, "think", Some(entry_pos)),
                    trace_id: trace_id.clone(),
                    parent_id: Some(parent_id.clone()),
                    kind: SpanKind::Custom,
                    name: format!("thinking · {}", level),
                    start: entry_timestamp,
                    end: Some(entry_timestamp),
                    status: SpanStatus::Ok,
                    attributes: Some(attrs),
                    content: None,
                    usage: None,
                    model: None,
                    provider: None,
                    tags: None,
                    error_message: None,
                    dropped_children: None,
                };
                let span_id = span.id.clone();
                push_span(&mut all_spans, &mut span_index, span);
                produced = Some(span_id);
            }

            "session_info" => {
                if let Some(name) = entry.get("name").and_then(Value::as_str) {
                    current_name = Some(name.to_string());
                }
                bump(&mut skipped, "session_info");
            }

            "label" => {
                let target_entry = entry.get("targetId").and_then(Value::as_str);
                let label = entry.get("label").and_then(Value::as_str);
                if let (Some(target), Some(label)) = (target_entry, label) {
                    if let Some(span_id) = entry_span_id.get(target) {
                        if let Some(idx) = span_index.get(span_id).copied() {
                            all_spans[idx].add_tag(format!("label:{}", label));
                        }
                    }
                }
                bump(&mut skipped, "label");
            }

            "context_edit" | "usage" | "custom" => {
                bump(&mut skipped, entry_type);
            }

            other => {
                bump(&mut skipped, &format!("unknown:{}", other));
            }
        }

        if let Some(span_id) = produced {
            if let Some(id) = &entry_id {
                entry_span_id.insert(id.clone(), span_id);
            }
        }
        if let Some(id) = &entry_id {
            last_leaf_id = Some(id.clone());
            previous_entry_id = Some(id.clone());
        }
    }
    let _ = last_leaf_id;

    // An empty session still needs a usable (zero-width) root.
    let mut last_time = started_at;
    for span in &all_spans {
        if let Some(end) = span.end {
            last_time = last_time.max(end);
        }
    }
    all_spans[0].end = Some(last_time);

    let (validated, mut found) = validate_spans(&all_spans);
    issues.append(&mut found);

    if let Some(first) = raw.bad_lines.first() {
        issues.push(TraceIssue::new(
            TraceIssueCode::MissingTimestamp,
            Severity::Warning,
            format!(
                "{} unparseable line(s) skipped (first at line {})",
                raw.bad_lines.len(),
                first.line
            ),
        ));
    }

    let name = current_name
        .or_else(|| first_user_text(&raw.entries))
        .or_else(|| cwd.as_deref().map(basename))
        .unwrap_or_else(|| format!("session {}", clip_chars(&session_id, 8)));

    let trace = Trace {
        id: trace_id,
        name,
        cwd,
        model: current_model_id.clone(),
        provider: current_model_provider.clone(),
        started_at,
        ended_at: Some(last_time),
        source: TraceSource {
            harness: Harness::pi(),
            file: options.file.clone(),
            session_id: Some(session_id),
        },
        spans: validated.clone(),
        links: Vec::new(),
        issues,
        totals: compute_totals(&validated, Some(started_at), Some(last_time)),
    };

    AdaptedTrace { trace: refresh_trace(trace), skipped }
}

struct AssistantArgs<'a> {
    entry: &'a Value,
    entry_pos: usize,
    message: &'a Value,
    trace_id: &'a str,
    parent_id: &'a str,
    at: i64,
    request_at: i64,
    provider: Option<String>,
    model: Option<String>,
    latency_hint_ms: Option<i64>,
}

fn assistant_span(args: AssistantArgs<'_>) -> Span {
    let AssistantArgs {
        entry,
        entry_pos,
        message,
        trace_id,
        parent_id,
        at,
        request_at,
        provider,
        model,
        latency_hint_ms,
    } = args;
    let start = clamp_start(request_at, at);
    let duration_ms = (at - start).max(0);
    let provider = message
        .get("provider")
        .and_then(Value::as_str)
        .map(str::to_string)
        .or(provider);
    let model_id = message
        .get("responseModel")
        .and_then(Value::as_str)
        .or_else(|| message.get("model").and_then(Value::as_str))
        .map(str::to_string)
        .or(model);
    let blocks = blocks(message.get("content"));
    let has_tool_calls = blocks
        .iter()
        .any(|b| b.get("type").and_then(Value::as_str) == Some("toolCall"));
    let stop_reason = message.get("stopReason").and_then(Value::as_str).unwrap_or("");
    let status = match stop_reason {
        "error" => SpanStatus::Error,
        "aborted" => SpanStatus::Cancelled,
        "pending" => SpanStatus::Running,
        _ => SpanStatus::Ok,
    };

    let mut attrs = Map::new();
    for (key, value) in [("api", message.get("api")), ("stopReason", message.get("stopReason")), ("thinkingLevel", message.get("thinkingLevel"))] {
        if let Some(v) = value {
            if !v.is_null() {
                attrs.insert(key.to_string(), v.clone());
            }
        }
    }
    attrs.insert("hasToolCalls".into(), json!(has_tool_calls));
    let content_types: Vec<&str> = blocks
        .iter()
        .filter_map(|b| b.get("type").and_then(Value::as_str))
        .collect();
    attrs.insert("contentTypes".into(), json!(content_types));
    // Real request latency, recovered as (response timestamp - request
    // timestamp). Exact for non-streaming calls; an upper bound otherwise.
    attrs.insert("durationMs".into(), json!(duration_ms));
    if let Some(hint) = latency_hint_ms.filter(|h| *h >= 0) {
        attrs.insert("latencyHintMs".into(), json!(hint));
    }

    Span {
        id: span_id_for(entry, trace_id, "llm", Some(entry_pos)),
        trace_id: trace_id.to_string(),
        parent_id: Some(parent_id.to_string()),
        kind: SpanKind::Llm,
        name: model_id.clone().unwrap_or_else(|| "llm call".to_string()),
        start,
        end: Some(at),
        status,
        attributes: Some(attrs),
        content: Some(to_content(message.get("content"))),
        usage: to_usage(message.get("usage")),
        model: model_id,
        provider,
        tags: None,
        error_message: message
            .get("errorMessage")
            .and_then(Value::as_str)
            .map(str::to_string),
        dropped_children: None,
    }
}

/// Stable id for an entry's span: `<trace>/<prefix>/<entry id>`.
///
/// The entry id falls back to the timestamp, then to a positional marker, so two
/// entries that both lack ids still get distinct spans instead of colliding.
pub fn span_id_for(entry: &Value, trace_id: &str, prefix: &str, index: Option<usize>) -> String {
    let tail = entry
        .get("id")
        .and_then(Value::as_str)
        .map(str::to_string)
        .or_else(|| {
            entry
                .get("timestamp")
                .and_then(Value::as_str)
                .map(str::to_string)
        })
        .unwrap_or_else(|| match index {
            Some(i) => format!("anon-{}", i),
            None => "anon".to_string(),
        });
    stable_id(&[trace_id, prefix, tail.as_str()])
}

/// When the request behind this entry was issued: its parent's entry timestamp.
fn request_time_for(
    entry: &Value,
    entries: &[Value],
    index: &HashMap<&str, usize>,
) -> Option<i64> {
    let parent_id = entry.get("parentId").and_then(Value::as_str)?;
    let i = index.get(parent_id)?;
    let t = entry_time(&entries[*i]);
    if t > 0 {
        Some(t)
    } else {
        None
    }
}

/// Timestamp at which an entry became final (persisted).
///
/// Always the entry-level ISO timestamp. For an assistant message this is when
/// the response arrived; `message.timestamp` is when the request was issued and
/// must not be used here or llm spans collapse to zero-width.
fn entry_time(entry: &Value) -> i64 {
    entry
        .get("timestamp")
        .and_then(Value::as_str)
        .and_then(to_millis)
        .unwrap_or(0)
}

fn first_entry_time(entries: &[Value]) -> Option<i64> {
    entries.iter().map(entry_time).find(|t| *t > 0)
}

fn to_millis(value: &str) -> Option<i64> {
    if value.is_empty() {
        return None;
    }
    DateTime::<FixedOffset>::parse_from_rfc3339(value)
        .ok()
        .map(|d| d.timestamp_millis())
}

fn now_millis() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

fn blocks(content: Option<&Value>) -> Vec<Value> {
    match content {
        None | Some(Value::Null) => Vec::new(),
        Some(Value::String(s)) => vec![json!({ "type": "text", "text": s })],
        Some(Value::Array(items)) => items.clone(),
        Some(_) => Vec::new(),
    }
}

fn to_content(content: Option<&Value>) -> Vec<SpanContent> {
    let mut out = Vec::new();
    for block in blocks(content) {
        match block.get("type").and_then(Value::as_str).unwrap_or("") {
            "text" => {
                let text = block.get("text").and_then(Value::as_str).unwrap_or("");
                if !text.is_empty() {
                    out.push(SpanContent::Text { text: truncate_text(text, MAX_TEXT) });
                }
            }
            "thinking" => {
                let text = block
                    .get("text")
                    .and_then(Value::as_str)
                    .or_else(|| block.get("thinking").and_then(Value::as_str))
                    .unwrap_or("");
                if !text.is_empty() {
                    out.push(SpanContent::Thinking {
                        text: truncate_text(text, MAX_TEXT),
                    });
                }
            }
            "toolCall" => {
                // `arguments` is passed through raw, not truncated: the TypeScript
                // adapter only truncates it where it lands in `attributes.input`.
                // Truncating here too turned a JSON object into a string in
                // content blocks and made the two servers disagree.
                out.push(SpanContent::ToolCall {
                    id: block
                        .get("id")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string(),
                    name: block
                        .get("name")
                        .and_then(Value::as_str)
                        .unwrap_or("tool")
                        .to_string(),
                    arguments: block.get("arguments").cloned().unwrap_or(Value::Null),
                });
            }
            "image" => {
                out.push(SpanContent::Image {
                    mime_type: block
                        .get("mimeType")
                        .and_then(Value::as_str)
                        .unwrap_or("image/png")
                        .to_string(),
                    byte_length: None,
                });
            }
            _ => {
                out.push(SpanContent::Json {
                    value: truncate_json(Some(&block)).unwrap_or(Value::Null),
                });
            }
        }
    }
    out
}

fn to_usage(usage: Option<&Value>) -> Option<SpanUsage> {
    let usage = usage?;
    if !usage.is_object() {
        return None;
    }
    let mut out = SpanUsage::default();
    out.input = usage.get("input").and_then(Value::as_u64);
    out.output = usage.get("output").and_then(Value::as_u64);
    out.cache_read = usage.get("cacheRead").and_then(Value::as_u64);
    out.cache_write = usage.get("cacheWrite").and_then(Value::as_u64);
    out.reasoning = usage.get("reasoning").and_then(Value::as_u64);
    out.total_tokens = usage.get("totalTokens").and_then(Value::as_u64);
    out.cost = usage
        .get("cost")
        .and_then(|c| c.get("total"))
        .and_then(Value::as_f64);
    if out.is_empty() {
        None
    } else {
        Some(out)
    }
}

fn first_text(content: Option<&Value>) -> Option<String> {
    for block in blocks(content) {
        if block.get("type").and_then(Value::as_str) == Some("text") {
            if let Some(text) = block.get("text").and_then(Value::as_str) {
                if !text.is_empty() {
                    return Some(text.to_string());
                }
            }
        }
    }
    None
}

fn first_user_text(entries: &[Value]) -> Option<String> {
    for entry in entries {
        if entry.get("type").and_then(Value::as_str) != Some("message") {
            continue;
        }
        let message = entry.get("message")?;
        if message.get("role").and_then(Value::as_str) != Some("user") {
            continue;
        }
        if let Some(text) = first_text(message.get("content")) {
            let collapsed = text.split_whitespace().collect::<Vec<_>>().join(" ");
            // `truncateText`, not a plain clip: the TS adapter appends
            // "…[N chars truncated]" to an over-long name, and the viewer shows
            // the name verbatim, so matching it keeps the two servers identical.
            return Some(truncate_text(&collapsed, 120));
        }
    }
    None
}

pub fn basename(path: &str) -> String {
    let parts: Vec<&str> = path
        .split(['/', '\\'])
        .filter(|p| !p.is_empty())
        .collect();
    parts.last().map(|p| p.to_string()).unwrap_or_else(|| path.to_string())
}

pub fn truncate_text(text: &str, max: usize) -> String {
    if text.is_empty() {
        return String::new();
    }
    // Length is measured in UTF-16 code units to match `String.prototype.length`
    // in the TypeScript adapter; only the head is ever shown, so the difference
    // matters solely for the "N chars truncated" tail.
    let len = text.encode_utf16().count();
    if len <= max {
        return text.to_string();
    }
    let head = take_utf16(text, max);
    format!("{}\n…[{} chars truncated]", head, len - max)
}

/// First `count` UTF-16 code units of `text`, never splitting a surrogate pair.
fn take_utf16(text: &str, count: usize) -> String {
    let mut out = String::new();
    let mut used = 0;
    for ch in text.chars() {
        let width = ch.len_utf16();
        if used + width > count {
            break;
        }
        used += width;
        out.push(ch);
    }
    out
}

/// Truncate a JSON value by serialising it; over-long payloads become a string.
pub fn truncate_json(value: Option<&Value>) -> Option<Value> {
    let value = value?;
    if value.is_null() {
        return Some(Value::Null);
    }
    match serde_json::to_string(value) {
        Ok(text) if text.encode_utf16().count() <= MAX_ATTRIBUTE_CHARS => Some(value.clone()),
        Ok(text) => {
            let head = take_utf16(&text, MAX_ATTRIBUTE_CHARS);
            Some(Value::String(format!("{}…[truncated]", head)))
        }
        Err(_) => Some(Value::String("[unserializable]".to_string())),
    }
}

fn summarize_details(details: Option<&Value>) -> Option<Value> {
    let details = details?;
    match details {
        Value::Null => Some(Value::Null),
        Value::Object(map) => Some(json!({
            "keys": map.keys().take(20).collect::<Vec<_>>(),
            "byteLength": byte_length_of(Some(details)),
        })),
        Value::Array(_) => Some(json!({
            "keys": Vec::<String>::new(),
            "byteLength": byte_length_of(Some(details)),
        })),
        _ => truncate_json(Some(details)),
    }
}

fn byte_length_of(value: Option<&Value>) -> usize {
    // JS `JSON.stringify(x).length` counts UTF-16 code units, not bytes. A
    // multi-byte character therefore differs by one per byte above two; the
    // viewer shows this number, so it has to match the node server's.
    match value {
        None | Some(Value::Null) => 0,
        Some(v) => match serde_json::to_string(v) {
            Ok(text) => text.encode_utf16().count(),
            Err(_) => 0,
        },
    }
}

fn clamp_start(start: i64, fallback: i64) -> i64 {
    if start <= 0 {
        return fallback;
    }
    if fallback == 0 {
        start
    } else {
        start.min(fallback)
    }
}

fn bump(counter: &mut BTreeMap<String, u32>, key: &str) {
    *counter.entry(key.to_string()).or_insert(0) += 1;
}

fn clip_chars(s: &str, max: usize) -> String {
    s.chars().take(max).collect()
}

fn push_span(all: &mut Vec<Span>, index: &mut HashMap<String, usize>, span: Span) {
    index.insert(span.id.clone(), all.len());
    all.push(span);
}

fn register_blocks(
    span: &Span,
    message: &Value,
    trace_id: &str,
    all: &mut Vec<Span>,
    tool_call_owners: &mut HashMap<String, (String, Value, Option<Value>)>,
) {
    for block in blocks(message.get("content")) {
        match block.get("type").and_then(Value::as_str).unwrap_or("") {
            "toolCall" => {
                let id = block.get("id").and_then(Value::as_str);
                if let Some(id) = id {
                    tool_call_owners.insert(
                        id.to_string(),
                        (
                            span.id.clone(),
                            message.clone(),
                            block.get("arguments").cloned(),
                        ),
                    );
                }
                let name = block.get("name").and_then(Value::as_str).unwrap_or("tool");
                if let Some(idx) = all.iter().position(|s| s.id == span.id) {
                    if let Some(attrs) = all[idx].attributes.as_mut() {
                        if let Some(v) = truncate_json(block.get("arguments")) {
                            attrs.insert(format!("toolCall:{}", name), v);
                        }
                    }
                }
            }
            "thinking" => {
                let text = block.get("text").and_then(Value::as_str).unwrap_or("");
                all.push(Span {
                    id: format!("{}:thinking:{}", span.id, all.len()),
                    trace_id: trace_id.to_string(),
                    parent_id: Some(span.id.clone()),
                    kind: SpanKind::Thinking,
                    name: "thinking".to_string(),
                    start: span.start,
                    end: Some(span.start),
                    status: SpanStatus::Ok,
                    attributes: None,
                    content: Some(vec![SpanContent::Thinking {
                        text: truncate_text(text, MAX_TEXT),
                    }]),
                    usage: None,
                    model: None,
                    provider: None,
                    tags: None,
                    error_message: None,
                    dropped_children: None,
                });
            }
            _ => {}
        }
    }
}

fn add_nested_calls(span: &Span, message: &Value, trace_id: &str, all: &mut Vec<Span>) {
    let calls = message
        .get("nestedCalls")
        .and_then(|n| n.get("calls"))
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    for call in calls {
        let duration = call.get("durationMs").and_then(Value::as_i64).unwrap_or(0);
        let status = match call.get("status").and_then(Value::as_str).unwrap_or("") {
            "error" => SpanStatus::Error,
            "unfinished" => SpanStatus::Running,
            _ => SpanStatus::Ok,
        };
        let call_id = call
            .get("id")
            .and_then(Value::as_str)
            .map(str::to_string)
            .unwrap_or_else(|| format!("{}", all.len()));
        let mut attrs = Map::new();
        attrs.insert("nested".into(), json!(true));
        if let Some(v) = truncate_json(call.get("arguments")) {
            attrs.insert("input".into(), v);
        }
        all.push(Span {
            id: format!("{}:nested:{}", span.id, call_id),
            trace_id: trace_id.to_string(),
            parent_id: Some(span.id.clone()),
            kind: SpanKind::Tool,
            name: call
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or("nested tool")
                .to_string(),
            start: span.start,
            end: Some(span.start + duration),
            status,
            attributes: Some(attrs),
            content: None,
            usage: None,
            model: None,
            provider: None,
            tags: None,
            error_message: call
                .get("error")
                .and_then(Value::as_str)
                .map(str::to_string),
            dropped_children: None,
        });
    }
}
