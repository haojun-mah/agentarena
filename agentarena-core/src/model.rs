//! Canonical agent-trace model, ported from `packages/schema/src/types.ts`.
//!
//! A trace is a flat list of spans that form a tree via `parent_id`. The model is
//! deliberately transport-agnostic: every adapter normalizes into these types and
//! every frontend reads only these types. The JSON shape is the contract with the
//! TypeScript viewer, so field names are camelCase on the wire and `undefined`
//! fields are omitted rather than serialized as `null` — `Option<T>` plus
//! `skip_serializing_if` reproduces TypeScript's `?` exactly.

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

/// Milliseconds since the Unix epoch. All times are epoch millis, never ISO strings.
pub type Millis = i64;

/// Span kinds, matching the OpenTelemetry GenAI conventions where they exist.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SpanKind {
    Agent,
    Llm,
    Tool,
    Retrieval,
    Embedding,
    Thinking,
    Message,
    Loop,
    Node,
    Error,
    Custom,
}

impl SpanKind {
    /// The wire string, used where a free-form kind arrives from JSON.
    pub fn as_str(self) -> &'static str {
        match self {
            SpanKind::Agent => "agent",
            SpanKind::Llm => "llm",
            SpanKind::Tool => "tool",
            SpanKind::Retrieval => "retrieval",
            SpanKind::Embedding => "embedding",
            SpanKind::Thinking => "thinking",
            SpanKind::Message => "message",
            SpanKind::Loop => "loop",
            SpanKind::Node => "node",
            SpanKind::Error => "error",
            SpanKind::Custom => "custom",
        }
    }

    pub fn parse(value: &str) -> Option<SpanKind> {
        Some(match value {
            "agent" => SpanKind::Agent,
            "llm" => SpanKind::Llm,
            "tool" => SpanKind::Tool,
            "retrieval" => SpanKind::Retrieval,
            "embedding" => SpanKind::Embedding,
            "thinking" => SpanKind::Thinking,
            "message" => SpanKind::Message,
            "loop" => SpanKind::Loop,
            "node" => SpanKind::Node,
            "error" => SpanKind::Error,
            "custom" => SpanKind::Custom,
            _ => return None,
        })
    }

    /// Kinds that represent work rather than an envelope around other spans.
    /// `busy_ms` unions only these intervals.
    pub fn is_work(self) -> bool {
        matches!(
            self,
            SpanKind::Llm
                | SpanKind::Tool
                | SpanKind::Retrieval
                | SpanKind::Embedding
                | SpanKind::Thinking
        )
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SpanStatus {
    Ok,
    Error,
    Running,
    Pending,
    Cancelled,
}

impl SpanStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            SpanStatus::Ok => "ok",
            SpanStatus::Error => "error",
            SpanStatus::Running => "running",
            SpanStatus::Pending => "pending",
            SpanStatus::Cancelled => "cancelled",
        }
    }

    pub fn is_terminal(self) -> bool {
        matches!(self, SpanStatus::Ok | SpanStatus::Error | SpanStatus::Cancelled)
    }
}

/// Token accounting for a single span. Absent means "not reported".
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpanUsage {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub input: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub output: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cache_read: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cache_write: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reasoning: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total_tokens: Option<u64>,
    /// USD cost, total for this span.
    #[serde(skip_serializing_if = "Option::is_none", serialize_with = "js_number::opt")]
    pub cost: Option<f64>,
}

impl SpanUsage {
    pub fn is_empty(&self) -> bool {
        *self == SpanUsage::default()
    }
}

/// A content block carried by llm/message/tool spans. Mirrors pi's message blocks.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum SpanContent {
    #[serde(rename = "text")]
    Text { text: String },
    #[serde(rename = "thinking")]
    Thinking { text: String },
    #[serde(rename = "toolCall")]
    ToolCall {
        #[serde(default)]
        id: String,
        name: String,
        #[serde(default)]
        arguments: Value,
    },
    #[serde(rename = "toolResult")]
    ToolResult {
        #[serde(default, rename = "toolCallId")]
        tool_call_id: String,
        #[serde(default, rename = "toolName")]
        tool_name: String,
        #[serde(default)]
        text: String,
        #[serde(default, rename = "isError")]
        is_error: bool,
    },
    #[serde(rename = "image")]
    Image {
        #[serde(default = "default_mime", rename = "mimeType")]
        mime_type: String,
        #[serde(default, skip_serializing_if = "Option::is_none", rename = "byteLength")]
        byte_length: Option<u64>,
    },
    /// Any block an adapter could not classify, kept verbatim.
    #[serde(rename = "json")]
    Json { value: Value },
}

fn default_mime() -> String {
    "image/png".to_string()
}

/// One unit of work. Spans nest; the root spans have `parent_id == None`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Span {
    pub id: String,
    pub trace_id: String,
    pub parent_id: Option<String>,
    pub kind: SpanKind,
    /// Short human label, e.g. tool name, model id, node title.
    pub name: String,
    pub start: Millis,
    /// `None` while the span is still open (status "running").
    pub end: Option<Millis>,
    pub status: SpanStatus,
    /// Model identifier, when the span represents an LLM call.
    ///
    /// Field order matters: serde writes fields in declaration order and the
    /// viewer's `JSON.stringify`-based parity checks compare the two servers
    /// byte for byte. The adapter constructors in `packages/pi-trace/src/adapt.ts`
    /// spread `model`, `provider` and `errorMessage` in before `attributes`, so
    /// they are declared here in that same position.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    /// Free-form tags used for filtering (e.g. "parallel", "arena:node3").
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tags: Option<Vec<String>>,
    /// Error message when status is "error".
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_message: Option<String>,
    /// Arbitrary structured detail; adapters put raw payloads here.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attributes: Option<Map<String, Value>>,
    /// Ordered content blocks, for llm/message/tool spans.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub content: Option<Vec<SpanContent>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usage: Option<SpanUsage>,
    /// How many child spans were dropped/folded by an adapter.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dropped_children: Option<u32>,
}

impl Span {
    /// Clamped duration in millis, or `None` when still open.
    pub fn duration_ms(&self) -> Option<Millis> {
        self.end.map(|end| (end - self.start).max(0))
    }

    pub fn add_tag(&mut self, tag: String) {
        self.tags.get_or_insert_with(Vec::new).push(tag);
    }
}

/// A hard link between two spans that is not a parent/child edge.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpanLink {
    pub from: String,
    pub to: String,
    pub kind: LinkKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum LinkKind {
    Retry,
    Handoff,
    Reference,
    Spawn,
}

impl LinkKind {
    pub fn as_str(self) -> &'static str {
        match self {
            LinkKind::Retry => "retry",
            LinkKind::Handoff => "handoff",
            LinkKind::Reference => "reference",
            LinkKind::Spawn => "spawn",
        }
    }

    pub fn parse(value: &str) -> Option<LinkKind> {
        Some(match value {
            "retry" => LinkKind::Retry,
            "handoff" => LinkKind::Handoff,
            "reference" => LinkKind::Reference,
            "spawn" => LinkKind::Spawn,
            _ => return None,
        })
    }
}

/// Which harness produced a trace.
///
/// A validated string, not a closed enum, for the same reason the TypeScript
/// `TraceSource.harness` is: every new adapter would otherwise need a schema
/// change here, in `packages/schema`, and in the viewer at once, and a trace
/// naming a harness this build has not heard of would be refused at ingest —
/// which is what happened when `claude-trace` posted `"claude-code"` and this
/// server answered `400 invalid_trace`, while the same trace under `"unknown"`
/// was stored fine.
///
/// Deserialization is deliberately lenient in the same way `readableTrace` is:
/// a name that is not usable (empty, over-long, control characters, surrounding
/// space) becomes `Unknown` rather than failing the whole trace. The node server
/// stores such a trace, so refusing it here would be a parity break — and a bad
/// label is not a reason to lose a session's spans.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct Harness(String);

impl Harness {
    /// Names this build recognises. Any other valid name is still accepted.
    pub const KNOWN: [&'static str; 5] = ["pi", "arena", "otel", "claude-code", "unknown"];

    pub fn pi() -> Self {
        Harness("pi".to_string())
    }
    pub fn arena() -> Self {
        Harness("arena".to_string())
    }
    pub fn otel() -> Self {
        Harness("otel".to_string())
    }
    pub fn unknown() -> Self {
        Harness("unknown".to_string())
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }

    /// A name a stored trace may carry: non-empty, bounded, no surrounding space,
    /// and only the characters a label needs. Mirrors `isHarnessName` in
    /// `packages/schema/src/types.ts` — the two must agree, because the same
    /// field is written by the adapters and validated on both servers.
    pub fn is_valid_name(value: &str) -> bool {
        if value.is_empty() || value.len() > 64 {
            return false;
        }
        if value.trim() != value {
            return false;
        }
        value
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '.' || c == ':' || c == '-')
    }

    /// The declared name when it is usable, `Unknown` otherwise.
    pub fn parse(value: &str) -> Self {
        if Self::is_valid_name(value) {
            Harness(value.to_string())
        } else {
            Self::unknown()
        }
    }
}

impl Default for Harness {
    fn default() -> Self {
        Self::unknown()
    }
}

impl std::fmt::Display for Harness {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl From<&str> for Harness {
    fn from(value: &str) -> Self {
        Harness::parse(value)
    }
}

impl Serialize for Harness {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(&self.0)
    }
}

impl<'de> Deserialize<'de> for Harness {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let name = String::deserialize(deserializer)?;
        Ok(Harness::parse(&name))
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TraceSource {
    /// Which harness or system produced this trace.
    ///
    /// `default` matches the node server, which repairs a missing source to
    /// `{harness: "unknown"}` rather than rejecting the trace. Without it this
    /// server answered 400 for a payload the other server stores, so the two
    /// disagreed about whether a trace without a declared harness exists.
    #[serde(default)]
    pub harness: Harness,
    /// Absolute path on disk, when the trace came from a file.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub file: Option<String>,
    /// Session id inside the harness, when applicable.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
}

// `TraceSource` now derives `Default` (above): with `Harness: Default` every
// field's default is what a trace with no declared source should have.

/// Rolled-up counters, computed by [`crate::tree::compute_totals`].
#[derive(Debug, Clone, Default, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TraceTotals {
    pub span_count: u64,
    pub llm_calls: u64,
    pub tool_calls: u64,
    pub errors: u64,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub total_tokens: u64,
    #[serde(serialize_with = "js_number::plain")]
    pub cost: f64,
    /// Wall-clock duration of the whole trace.
    pub duration_ms: i64,
    /// Sum of the union of work-span intervals (overcounts parallelism once).
    pub busy_ms: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum TraceIssueCode {
    OrphanSpan,
    DuplicateId,
    CycleDetected,
    NegativeDuration,
    MissingTimestamp,
    UnknownKind,
    UnknownStatus,
    EmptyTrace,
}

impl TraceIssueCode {
    pub fn as_str(self) -> &'static str {
        match self {
            TraceIssueCode::OrphanSpan => "orphan-span",
            TraceIssueCode::DuplicateId => "duplicate-id",
            TraceIssueCode::CycleDetected => "cycle-detected",
            TraceIssueCode::NegativeDuration => "negative-duration",
            TraceIssueCode::MissingTimestamp => "missing-timestamp",
            TraceIssueCode::UnknownKind => "unknown-kind",
            TraceIssueCode::UnknownStatus => "unknown-status",
            TraceIssueCode::EmptyTrace => "empty-trace",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Severity {
    Warning,
    Error,
}

/// A structural problem found while normalizing. Surfaced in the UI, never thrown.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TraceIssue {
    pub code: TraceIssueCode,
    pub severity: Severity,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub span_id: Option<String>,
}

impl TraceIssue {
    pub fn new(code: TraceIssueCode, severity: Severity, message: impl Into<String>) -> Self {
        TraceIssue { code, severity, message: message.into(), span_id: None }
    }

    pub fn with_span(mut self, span_id: impl Into<String>) -> Self {
        self.span_id = Some(span_id.into());
        self
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Trace {
    pub id: String,
    /// Display name; falls back to the first user message in the UI.
    pub name: String,
    /// Working directory / project the agent ran in.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    pub started_at: Millis,
    pub ended_at: Option<Millis>,
    pub source: TraceSource,
    pub spans: Vec<Span>,
    #[serde(default)]
    pub links: Vec<SpanLink>,
    #[serde(default)]
    pub issues: Vec<TraceIssue>,
    pub totals: TraceTotals,
}

impl Trace {
    /// Short summary used by `/api/runs`, matching the viewer's `RunSummary`.
    pub fn summary(&self) -> TraceSummary {
        TraceSummary {
            id: self.id.clone(),
            name: self.name.clone(),
            harness: self.source.harness.to_string(),
            started_at: self.started_at,
            ended_at: self.ended_at,
            totals: self.totals,
        }
    }
}

/// One row of `/api/runs`.
///
/// JSON numbers are written the way `JSON.stringify` writes them: a float with no
/// fractional part prints without the trailing `.0`. Both forms parse to the same
/// double, so this changes nothing for the viewer — it just makes the Rust and node
/// responses byte-identical, which is what the parity test asserts.
pub mod js_number {
    use serde::Serializer;

    /// Serialize `f64` as an integer when it is integral, as JS does for `0`.
    pub fn plain<S: Serializer>(value: &f64, serializer: S) -> Result<S::Ok, S::Error> {
        if value.is_finite() && value.fract() == 0.0 && value.abs() < 9.0e15 {
            serializer.serialize_i64(*value as i64)
        } else {
            serializer.serialize_f64(*value)
        }
    }

    pub fn opt<S: Serializer>(value: &Option<f64>, serializer: S) -> Result<S::Ok, S::Error> {
        match value {
            Some(v) => plain(v, serializer),
            None => serializer.serialize_none(),
        }
    }
}

/// One row of `/api/runs`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TraceSummary {
    pub id: String,
    pub name: String,
    pub harness: String,
    pub started_at: Millis,
    pub ended_at: Option<Millis>,
    pub totals: TraceTotals,
}
