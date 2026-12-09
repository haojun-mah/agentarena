//! Tree algebra over the flat span list, ported from `packages/schema/src/tree.ts`.
//!
//! Every view wants a different projection of the same tree (rows, nodes, edges,
//! a flattened timeline). Those projections live here, not in a renderer, so they
//! are testable and reusable by the CLI, the TUI and the HTTP server. The suite in
//! `tests/tree_contract.rs` is the port of `packages/schema/test/tree.test.ts` and
//! is the compatibility contract with the TypeScript app.

use std::collections::{HashMap, HashSet};

use crate::model::{
    Millis, Severity, Span, SpanKind, SpanLink, Trace, TraceIssue, TraceIssueCode, TraceTotals,
};

/// One node of the parent/child forest.
#[derive(Debug, Clone, PartialEq)]
pub struct SpanNode {
    pub span: Span,
    pub children: Vec<SpanNode>,
    pub depth: usize,
}

/// Index the parent/child relation: `children_of[i]` are the spans whose parent
/// is `spans[i]`, and `roots` are the spans whose parent is null or missing.
///
/// Duplicate ids are [`validate_spans`]' business; here the first occurrence wins
/// so the structure stays a forest even on unvalidated input.
fn child_index(spans: &[Span]) -> (Vec<Vec<usize>>, Vec<usize>) {
    let index: HashMap<&str, usize> =
        spans.iter().enumerate().map(|(i, s)| (s.id.as_str(), i)).collect();
    let mut children_of: Vec<Vec<usize>> = vec![Vec::new(); spans.len()];
    let mut roots: Vec<usize> = Vec::new();
    let mut seen_ids: HashSet<&str> = HashSet::new();
    for (i, span) in spans.iter().enumerate() {
        if !seen_ids.insert(span.id.as_str()) {
            continue;
        }
        match span.parent_id.as_deref().and_then(|p| index.get(p)) {
            Some(&parent) if parent != i => children_of[parent].push(i),
            _ => roots.push(i),
        }
    }
    (children_of, roots)
}

/// Pre-order traversal as `(span index, depth)` pairs.
///
/// Iterative on purpose: real sessions contain parent chains over a thousand deep,
/// and a recursive walk overflows the stack they are rendered on.
fn preorder(spans: &[Span], children_of: &[Vec<usize>], roots: &[usize]) -> Vec<(usize, usize)> {
    let mut out: Vec<(usize, usize)> = Vec::new();
    let mut visited: HashSet<usize> = HashSet::new();
    let mut stack: Vec<(usize, usize)> = roots.iter().rev().map(|&i| (i, 0usize)).collect();
    while let Some((index, depth)) = stack.pop() {
        if !visited.insert(index) {
            continue;
        }
        out.push((index, depth));
        let mut children = children_of[index].clone();
        children.sort_by(|a, b| {
            spans[*a].start.cmp(&spans[*b].start).then_with(|| spans[*a].id.cmp(&spans[*b].id))
        });
        for child in children.into_iter().rev() {
            stack.push((child, depth + 1));
        }
    }
    out
}

/// Build the forest. Roots are spans whose parent is null or missing.
///
/// Children are ordered by `start`, then by id, so the tree is deterministic
/// regardless of the order spans arrive in.
pub fn build_forest(spans: &[Span]) -> Vec<SpanNode> {
    let (children_of, roots) = child_index(spans);
    let order = preorder(spans, &children_of, &roots);
    let mut buckets: HashMap<usize, SpanNode> = HashMap::new();
    for &(index, depth) in order.iter().rev() {
        let mut taken: Vec<SpanNode> = Vec::new();
        for &child in &children_of[index] {
            if let Some(node) = buckets.remove(&child) {
                taken.push(node);
            }
        }
        taken.sort_by(|a, b| {
            a.span.start.cmp(&b.span.start).then_with(|| a.span.id.cmp(&b.span.id))
        });
        buckets.insert(index, SpanNode { span: spans[index].clone(), children: taken, depth });
    }
    let mut forest: Vec<SpanNode> =
        roots.iter().filter_map(|index| buckets.remove(index)).collect();
    forest.sort_by(|a, b| {
        a.span.start.cmp(&b.span.start).then_with(|| a.span.id.cmp(&b.span.id))
    });
    forest
}

/// Depth-first flatten, in start-time order.
pub fn flatten_forest(forest: &[SpanNode]) -> Vec<&SpanNode> {
    let mut out: Vec<&SpanNode> = Vec::new();
    let mut stack: Vec<&SpanNode> = forest.iter().rev().collect();
    while let Some(node) = stack.pop() {
        out.push(node);
        for child in node.children.iter().rev() {
            stack.push(child);
        }
    }
    out
}

/// A row of the Gantt-style timeline projection.
#[derive(Debug, Clone, PartialEq)]
pub struct TimelineRow<'a> {
    pub span: &'a Span,
    pub depth: usize,
    /// Index of the "lane" (one lane per distinct parent).
    pub lane: usize,
}

pub fn build_timeline_rows(spans: &[Span]) -> Vec<TimelineRow<'_>> {
    let (children_of, roots) = child_index(spans);
    let order = preorder(spans, &children_of, &roots);
    let mut lane_by_parent: HashMap<Option<&str>, usize> = HashMap::new();
    let mut next_lane = 0usize;
    let mut rows = Vec::with_capacity(order.len());
    for (index, depth) in order {
        let span = &spans[index];
        let key = span.parent_id.as_deref();
        let lane = *lane_by_parent.entry(key).or_insert_with(|| {
            let lane = next_lane;
            next_lane += 1;
            lane
        });
        rows.push(TimelineRow { span, depth, lane });
    }
    rows
}

#[derive(Debug, Clone, PartialEq)]
pub struct GraphNode<'a> {
    pub id: &'a str,
    pub span: &'a Span,
    pub depth: usize,
}

#[derive(Debug, Clone, PartialEq)]
pub struct GraphEdge {
    pub id: String,
    pub source: String,
    pub target: String,
    pub kind: String,
    pub label: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct SpanGraph<'a> {
    pub nodes: Vec<GraphNode<'a>>,
    pub edges: Vec<GraphEdge>,
}

/// Graph projection: parent/child edges plus explicit links, deduplicated.
pub fn build_graph<'a>(spans: &'a [Span], links: &[SpanLink]) -> SpanGraph<'a> {
    let (children_of, roots) = child_index(spans);
    let order = preorder(spans, &children_of, &roots);
    let present: HashSet<&str> = order.iter().map(|(i, _)| spans[*i].id.as_str()).collect();
    let nodes: Vec<GraphNode<'a>> = order
        .iter()
        .map(|&(index, depth)| GraphNode {
            id: spans[index].id.as_str(),
            span: &spans[index],
            depth,
        })
        .collect();
    let mut edges: Vec<GraphEdge> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();

    let push = |edge: GraphEdge, edges: &mut Vec<GraphEdge>, seen: &mut HashSet<String>| {
        if seen.insert(edge.id.clone()) {
            edges.push(edge);
        }
    };

    for &(index, _) in &order {
        let span = &spans[index];
        if let Some(parent) = span.parent_id.as_deref() {
            if present.contains(parent) {
                push(
                    GraphEdge {
                        id: format!("e:{parent}->{}", span.id),
                        source: parent.to_string(),
                        target: span.id.clone(),
                        kind: "child".to_string(),
                        label: None,
                    },
                    &mut edges,
                    &mut seen,
                );
            }
        }
    }

    for link in links {
        if !present.contains(link.from.as_str()) || !present.contains(link.to.as_str()) {
            continue;
        }
        push(
            GraphEdge {
                id: format!("l:{}:{}->{}", link.kind.as_str(), link.from, link.to),
                source: link.from.clone(),
                target: link.to.clone(),
                kind: link.kind.as_str().to_string(),
                label: link.label.clone(),
            },
            &mut edges,
            &mut seen,
        );
    }

    SpanGraph { nodes, edges }
}

/// Validate a raw span list and repair what can be repaired without losing
/// information. Returns the accepted spans plus issues.
pub fn validate_spans(spans: &[Span]) -> (Vec<Span>, Vec<TraceIssue>) {
    let mut issues: Vec<TraceIssue> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    let mut accepted: Vec<Span> = Vec::new();

    for span in spans {
        if !seen.insert(span.id.clone()) {
            issues.push(
                TraceIssue::new(
                    TraceIssueCode::DuplicateId,
                    Severity::Error,
                    format!("Duplicate span id \"{}\"", span.id),
                )
                .with_span(&span.id),
            );
            continue;
        }
        accepted.push(span.clone());
    }

    let by_id: HashMap<&str, &Span> =
        accepted.iter().map(|span| (span.id.as_str(), span)).collect();
    for span in &accepted {
        if let Some(parent) = span.parent_id.as_deref() {
            if !by_id.contains_key(parent) {
                issues.push(
                    TraceIssue::new(
                        TraceIssueCode::OrphanSpan,
                        Severity::Warning,
                        format!("Span \"{}\" references missing parent \"{parent}\"", span.id),
                    )
                    .with_span(&span.id),
                );
            }
        }
        if let Some(end) = span.end {
            if end < span.start {
                issues.push(
                    TraceIssue::new(
                        TraceIssueCode::NegativeDuration,
                        Severity::Warning,
                        format!("Span \"{}\" ends before it starts", span.id),
                    )
                    .with_span(&span.id),
                );
            }
        }
        if span.start <= 0 {
            issues.push(
                TraceIssue::new(
                    TraceIssueCode::MissingTimestamp,
                    Severity::Warning,
                    format!("Span \"{}\" has no usable start time", span.id),
                )
                .with_span(&span.id),
            );
        }
    }

    if let Some(cycle) = find_cycle(&accepted) {
        issues.push(TraceIssue::new(
            TraceIssueCode::CycleDetected,
            Severity::Error,
            format!("Parent/child cycle detected: {}", cycle.join(" -> ")),
        ));
    }

    if accepted.is_empty() {
        issues.push(TraceIssue::new(
            TraceIssueCode::EmptyTrace,
            Severity::Warning,
            "Trace contains no spans",
        ));
    }

    (accepted, issues)
}

fn find_cycle(spans: &[Span]) -> Option<Vec<String>> {
    const UNVISITED: u8 = 0;
    const ACTIVE: u8 = 1;
    const DONE: u8 = 2;

    let by_id: HashMap<&str, &Span> =
        spans.iter().map(|span| (span.id.as_str(), span)).collect();
    let mut state: HashMap<&str, u8> = HashMap::new();
    let mut stack: Vec<&str> = Vec::new();

    for span in spans {
        // Iterative DFS up the parent chain; a cycle shows up as ACTIVE re-entry.
        let mut chain: Vec<&str> = Vec::new();
        let mut cursor = Some(span.id.as_str());
        while let Some(id) = cursor {
            match state.get(id).copied().unwrap_or(UNVISITED) {
                DONE => break,
                ACTIVE => {
                    let at = stack.iter().position(|s| *s == id).unwrap_or(0);
                    let mut cycle: Vec<String> =
                        stack[at..].iter().map(|s| (*s).to_string()).collect();
                    cycle.push(id.to_string());
                    return Some(cycle);
                }
                _ => {}
            }
            state.insert(id, ACTIVE);
            stack.push(id);
            chain.push(id);
            cursor = by_id.get(id).and_then(|s| s.parent_id.as_deref());
        }
        for id in chain {
            state.insert(id, DONE);
        }
        stack.clear();
    }
    None
}

/// Total length of the union of a set of intervals. Overlapping work must not
/// inflate "busy" time past wall-clock duration.
pub fn union_duration(intervals: &[(Millis, Millis)]) -> i64 {
    let mut sorted: Vec<(Millis, Millis)> =
        intervals.iter().copied().filter(|(a, b)| b > a).collect();
    if sorted.is_empty() {
        return 0;
    }
    sorted.sort_by_key(|(start, _)| *start);
    let mut total = 0;
    let (mut cur_start, mut cur_end) = sorted[0];
    for &(start, end) in &sorted[1..] {
        if start <= cur_end {
            cur_end = cur_end.max(end);
        } else {
            total += cur_end - cur_start;
            cur_start = start;
            cur_end = end;
        }
    }
    total + (cur_end - cur_start)
}

/// Roll up usage/error/duration counters across all spans.
pub fn compute_totals(
    spans: &[Span],
    trace_start: Option<Millis>,
    trace_end: Option<Millis>,
) -> TraceTotals {
    let mut totals = TraceTotals::default();
    let mut min_start = trace_start.unwrap_or(Millis::MAX);
    let mut max_end = trace_end.unwrap_or(Millis::MIN);
    let mut work: Vec<(Millis, Millis)> = Vec::new();

    for span in spans {
        totals.span_count += 1;
        if span.kind == SpanKind::Llm {
            totals.llm_calls += 1;
        }
        if span.kind == SpanKind::Tool {
            totals.tool_calls += 1;
        }
        if span.status == crate::model::SpanStatus::Error {
            totals.errors += 1;
        }
        if let Some(usage) = &span.usage {
            totals.input_tokens += usage.input.unwrap_or(0);
            totals.output_tokens += usage.output.unwrap_or(0);
            totals.total_tokens += usage
                .total_tokens
                .unwrap_or_else(|| usage.input.unwrap_or(0) + usage.output.unwrap_or(0));
            totals.cost += usage.cost.unwrap_or(0.0);
        }
        min_start = min_start.min(span.start);
        if let Some(end) = span.end {
            max_end = max_end.max(end);
            if span.kind.is_work() {
                work.push((span.start, end));
            }
        }
    }

    totals.busy_ms = union_duration(&work);
    totals.duration_ms =
        if min_start != Millis::MAX && max_end != Millis::MIN && max_end > min_start {
            max_end - min_start
        } else {
            0
        };
    totals
}

/// Recompute derived fields on a trace after spans change.
pub fn refresh_trace(mut trace: Trace) -> Trace {
    let ended_at = trace.ended_at.or_else(|| {
        trace
            .spans
            .iter()
            .filter_map(|span| span.end)
            .max()
    });
    trace.ended_at = ended_at;
    trace.totals = compute_totals(&trace.spans, Some(trace.started_at), ended_at);
    trace
}

/// All ancestors of a span, nearest first.
pub fn ancestors_of<'a>(span: &Span, by_id: &'a HashMap<String, Span>) -> Vec<&'a Span> {
    let mut out: Vec<&Span> = Vec::new();
    let mut seen: HashSet<&str> = HashSet::from([span.id.as_str()]);
    let mut cursor = span.parent_id.as_deref();
    while let Some(id) = cursor {
        if !seen.insert(id) {
            break;
        }
        let Some(parent) = by_id.get(id) else { break };
        out.push(parent);
        cursor = parent.parent_id.as_deref();
    }
    out
}

/// Descendants of a span including itself, in flatten order.
pub fn subtree_of<'a>(span_id: &str, spans: &'a [Span]) -> Vec<&'a Span> {
    let mut by_parent: HashMap<Option<&str>, Vec<&Span>> = HashMap::new();
    for span in spans {
        by_parent
            .entry(span.parent_id.as_deref())
            .or_default()
            .push(span);
    }
    let by_id: HashMap<&str, &Span> =
        spans.iter().map(|span| (span.id.as_str(), span)).collect();
    let mut out: Vec<&Span> = Vec::new();
    let mut stack: Vec<&str> = vec![span_id];
    let mut seen: HashSet<&str> = HashSet::new();
    while let Some(id) = stack.pop() {
        if !seen.insert(id) {
            continue;
        }
        let Some(span) = by_id.get(id) else { continue };
        out.push(span);
        if let Some(children) = by_parent.get(&Some(id)) {
            for child in children.iter().rev() {
                stack.push(child.id.as_str());
            }
        }
    }
    out
}

pub fn is_open(span: &Span) -> bool {
    span.end.is_none() || !span.status.is_terminal()
}
