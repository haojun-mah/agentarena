//! Turn/step projection: the data-model fix.
//!
//! Two things were wrong in the original viewer model, and both are fixed here
//! rather than in a frontend:
//!
//! 1. **Durations were derived from timestamp gaps.** The gap between one entry
//!    and the next is not a duration — it is idle time plus scheduling, and it
//!    silently sums to nonsense across parallel tool calls. pi already records the
//!    real number in `message.durationMs`; this module reads it and leaves a gap
//!    un-used rather than pretending it is work.
//!
//! 2. **Rows were a flat `parentId` chain, indented.** On a long run that chain is
//!    over a thousand rows deep, so the viewer either scrolls forever or truncates.
//!    Here the same entries project onto `(turn, step)`: a turn is one user prompt
//!    and everything it caused; a step is one assistant message plus the tool calls
//!    it issued, with parallel calls sharing a step. Depth stays 0..=2 instead of
//!    growing with the run.
//!
//! The projection is pure and lives in core so the TUI and the React viewer cannot
//! disagree about what a turn is.

use serde::{Deserialize, Serialize};

use crate::model::Millis;
use crate::session::{Entry, Role, Session};

/// What a row represents.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum RowKind {
    /// A user prompt: the start of a turn.
    Turn,
    /// One assistant message and the work it caused.
    Step,
    /// A tool result belonging to a step.
    Tool,
    /// An entry that is not part of the conversation (compaction, model change).
    Event,
}

impl RowKind {
    pub fn as_str(self) -> &'static str {
        match self {
            RowKind::Turn => "turn",
            RowKind::Step => "step",
            RowKind::Tool => "tool",
            RowKind::Event => "event",
        }
    }
}

/// One row of the projected conversation.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Row {
    /// Index into `Session::entries`.
    pub entry: usize,
    /// 1-based turn number; events before the first prompt are turn 0.
    pub turn: u32,
    /// 1-based step within the turn; 0 for turn headers and events.
    pub step: u32,
    pub kind: RowKind,
    /// Structural depth for rendering: 0 turn, 1 step, 2 tool.
    pub depth: u8,
    pub id: String,
    pub role: String,
    /// The label a frontend shows; never empty.
    pub label: String,
    /// Model-declared duration (`message.durationMs`), never a timestamp gap.
    pub duration_ms: Option<Millis>,
    /// Start of the entry, for ordering only.
    pub start: Millis,
    pub ok: bool,
    /// True when this tool call ran in parallel with the previous one in the step.
    pub parallel: bool,
}

/// Project a session onto turn/step rows.
///
/// `collapsed` holds ids of turns whose steps should be hidden, so the same
/// projection serves both the expanded and the folded view without recomputing.
pub fn project(session: &Session, collapsed: &std::collections::HashSet<String>) -> Vec<Row> {
    let mut rows: Vec<Row> = Vec::new();
    let mut turn = 0u32;
    let mut step = 0u32;
    let mut turn_open = false;
    // The id of the turn header whose steps are currently hidden.
    let mut hidden_turn: Option<String> = None;
    // Step of the last emitted row, to detect parallel tool calls.
    let mut last_step_start: Option<Millis> = None;
    let mut last_was_tool_in_step: Option<(u32, u32)> = None;

    for (index, entry) in session.entries.iter().enumerate() {
        let is_prompt = entry.role == Role::User && !entry.preview.is_empty();
        if is_prompt {
            turn += 1;
            step = 0;
            turn_open = true;
            hidden_turn = if collapsed.contains(&entry.id) { Some(entry.id.clone()) } else { None };
            rows.push(Row {
                entry: index,
                turn,
                step: 0,
                kind: RowKind::Turn,
                depth: 0,
                id: entry.id.clone(),
                role: "user".to_string(),
                label: entry.preview.clone(),
                duration_ms: entry.span_ms(),
                start: entry.ts,
                ok: true,
                parallel: false,
            });
            last_was_tool_in_step = None;
            continue;
        }

        let hidden = hidden_turn.is_some() && turn_open;
        match entry.role {
            Role::Assistant => {
                step += 1;
                last_step_start = Some(entry.ts);
                last_was_tool_in_step = None;
                if hidden {
                    continue;
                }
                rows.push(Row {
                    entry: index,
                    turn,
                    step,
                    kind: RowKind::Step,
                    depth: 1,
                    id: entry.id.clone(),
                    role: "assistant".to_string(),
                    label: step_label(entry),
                    // The real duration: what the model spent, if pi recorded it.
                    duration_ms: entry.span_ms(),
                    start: entry.ts,
                    ok: !entry.is_error,
                    parallel: false,
                });
            }
            Role::ToolResult => {
                let current_step = if step == 0 {
                    // A tool result before any assistant message still belongs to
                    // the turn; give it its own step so it is not orphaned.
                    step += 1;
                    step
                } else {
                    step
                };
                let parallel = matches!(last_was_tool_in_step, Some((t, s)) if t == turn && s == current_step);
                last_was_tool_in_step = Some((turn, current_step));
                if hidden {
                    continue;
                }
                let label = match (&entry.tool, entry.preview.is_empty()) {
                    (Some(name), true) => format!("{} result", name),
                    (_, _) => entry.preview.clone(),
                };
                rows.push(Row {
                    entry: index,
                    turn,
                    step: current_step,
                    kind: RowKind::Tool,
                    depth: 2,
                    id: entry.id.clone(),
                    role: "tool".to_string(),
                    label,
                    duration_ms: entry.span_ms(),
                    start: entry.ts,
                    ok: !entry.is_error,
                    parallel,
                });
            }
            _ => {
                if hidden {
                    continue;
                }
                rows.push(Row {
                    entry: index,
                    turn: if turn_open { turn } else { 0 },
                    step: 0,
                    kind: RowKind::Event,
                    depth: 1,
                    id: entry.id.clone(),
                    role: entry.role.as_str().to_string(),
                    label: entry.preview.clone(),
                    duration_ms: entry.span_ms(),
                    start: entry.ts,
                    ok: !entry.is_error,
                    parallel: false,
                });
            }
        }
    }

    // A step that never saw a declared duration but contains tool results can be
    // attributed only when every child declares one; otherwise it stays None.
    let _ = last_step_start;
    rows
}

/// Human label for an assistant step: the tool it asked for, else its text.
fn step_label(entry: &Entry) -> String {
    if let Some(call) = entry.tool_calls.first() {
        if entry.tool_calls.len() > 1 {
            return format!("{} +{}", call.name, entry.tool_calls.len() - 1);
        }
        return call.name.clone();
    }
    if !entry.preview.is_empty() {
        return entry.preview.clone();
    }
    if !entry.thinking.is_empty() {
        return "thinking".to_string();
    }
    "assistant".to_string()
}

/// Totals for a projected conversation, in the shape the viewer's sidebar wants.
#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectionTotals {
    pub turns: u32,
    /// Sum of model-declared durations only; gaps between entries never count.
    pub step_ms: i64,
    pub tool_ms: i64,
    pub errors: u32,
    /// Steps that ran in parallel with a previous step.
    pub parallel_steps: u32,
}

pub fn totals(rows: &[Row]) -> ProjectionTotals {
    let mut out = ProjectionTotals::default();
    for row in rows {
        match row.kind {
            RowKind::Turn => out.turns += 1,
            RowKind::Step => {
                if let Some(d) = row.duration_ms {
                    out.step_ms += d;
                }
                if row.parallel {
                    out.parallel_steps += 1;
                }
            }
            RowKind::Tool => {
                if let Some(d) = row.duration_ms {
                    out.tool_ms += d;
                }
                if row.parallel {
                    out.parallel_steps += 1;
                }
            }
            RowKind::Event => {}
        }
        if !row.ok {
            out.errors += 1;
        }
    }
    out
}
