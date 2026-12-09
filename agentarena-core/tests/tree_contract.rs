//! The compatibility contract with `packages/schema/test/tree.test.ts`.
//!
//! Every assertion here mirrors one in the TypeScript suite, in the same order, so
//! the two implementations cannot drift without one of the suites failing.

use std::collections::HashMap;

use agentarena_core::model::{Span, SpanKind, SpanStatus, SpanUsage, Trace, TraceIssueCode};
use agentarena_core::tree::{
    ancestors_of, build_forest, build_graph, build_timeline_rows, compute_totals, flatten_forest,
    refresh_trace, subtree_of, validate_spans,
};

fn span(id: &str, start: i64) -> SpanBuilder {
    SpanBuilder {
        span: Span {
            id: id.to_string(),
            trace_id: "t1".to_string(),
            parent_id: None,
            kind: SpanKind::Tool,
            name: id.to_string(),
            start,
            end: Some(start + 10),
            status: SpanStatus::Ok,
            attributes: None,
            content: None,
            usage: None,
            model: None,
            provider: None,
            tags: None,
            error_message: None,
            dropped_children: None,
        },
    }
}

/// Small builder so each test reads like the TypeScript literal it ports.
struct SpanBuilder {
    span: Span,
}

impl SpanBuilder {
    fn end(mut self, end: i64) -> Self {
        self.span.end = Some(end);
        self
    }
    fn kind(mut self, kind: SpanKind) -> Self {
        self.span.kind = kind;
        self
    }
    fn parent(mut self, parent: &str) -> Self {
        self.span.parent_id = Some(parent.to_string());
        self
    }
    fn status(mut self, status: SpanStatus) -> Self {
        self.span.status = status;
        self
    }
    fn usage(mut self, usage: SpanUsage) -> Self {
        self.span.usage = Some(usage);
        self
    }
    fn build(self) -> Span {
        self.span
    }
}

fn tree() -> Vec<Span> {
    vec![
        span("root", 1000).end(2000).kind(SpanKind::Agent).build(),
        span("a", 1100).end(1400).kind(SpanKind::Llm).parent("root").build(),
        span("b", 1500).end(1900).kind(SpanKind::Tool).parent("root").build(),
        span("b1", 1600).end(1700).kind(SpanKind::Tool).parent("b").build(),
    ]
}

#[test]
fn build_forest_nests_spans_by_parent_id_and_sorts_by_start() {
    let mut reversed = tree();
    reversed.reverse();
    let forest = build_forest(&reversed);
    assert_eq!(forest.len(), 1);
    assert_eq!(forest[0].span.id, "root");
    let children: Vec<&str> = forest[0].children.iter().map(|c| c.span.id.as_str()).collect();
    assert_eq!(children, vec!["a", "b"]);
    assert_eq!(forest[0].children[1].children[0].span.id, "b1");
    assert_eq!(forest[0].children[1].children[0].depth, 2);
}

#[test]
fn build_forest_treats_missing_parents_as_roots() {
    let forest = build_forest(&[span("x", 1).parent("gone").build()]);
    let ids: Vec<&str> = forest.iter().map(|n| n.span.id.as_str()).collect();
    assert_eq!(ids, vec!["x"]);
}

#[test]
fn flatten_forest_returns_depth_first_start_order() {
    let forest = build_forest(&tree());
    let ids: Vec<&str> = flatten_forest(&forest).iter().map(|n| n.span.id.as_str()).collect();
    assert_eq!(ids, vec!["root", "a", "b", "b1"]);
}

#[test]
fn build_timeline_rows_assigns_one_lane_per_parent() {
    let spans = tree();
    let rows = build_timeline_rows(&spans);
    let lanes: HashMap<&str, usize> =
        rows.iter().map(|r| (r.span.id.as_str(), r.lane)).collect();
    assert_eq!(lanes["a"], lanes["b"]);
    assert_ne!(lanes["b1"], lanes["a"]);
    let depths: Vec<usize> = rows.iter().map(|r| r.depth).collect();
    assert_eq!(depths, vec![0, 1, 1, 2]);
}

#[test]
fn build_graph_emits_child_edges_plus_explicit_links() {
    use agentarena_core::model::{LinkKind, SpanLink};
    let links = vec![SpanLink {
        from: "a".to_string(),
        to: "b".to_string(),
        kind: LinkKind::Retry,
        label: Some("retry 1".to_string()),
    }];
    let spans = tree();
    let graph = build_graph(&spans, &links);
    assert_eq!(graph.nodes.len(), 4);
    let child = graph.edges.iter().filter(|e| e.kind == "child").count();
    assert_eq!(child, 3);
    let retry = graph.edges.iter().find(|e| e.kind == "retry").expect("retry edge");
    assert_eq!(retry.source, "a");
    assert_eq!(retry.target, "b");
    assert_eq!(retry.label.as_deref(), Some("retry 1"));
}

#[test]
fn build_graph_drops_links_pointing_at_absent_spans() {
    use agentarena_core::model::{LinkKind, SpanLink};
    let links = vec![SpanLink {
        from: "a".to_string(),
        to: "nope".to_string(),
        kind: LinkKind::Reference,
        label: None,
    }];
    let spans = tree();
    let graph = build_graph(&spans, &links);
    assert!(!graph.edges.iter().any(|e| e.kind == "reference"));
}

#[test]
fn validate_spans_drops_duplicate_ids_and_reports_them() {
    let (spans, issues) =
        validate_spans(&[span("dup", 1).build(), span("dup", 2).build()]);
    assert_eq!(spans.len(), 1);
    assert!(issues.iter().any(|i| i.code == TraceIssueCode::DuplicateId));
}

#[test]
fn validate_spans_flags_orphans_and_negative_durations() {
    let (_, issues) = validate_spans(&[
        span("orphan", 10).parent("missing").build(),
        span("backwards", 100).end(50).build(),
    ]);
    let mut codes: Vec<&str> = issues.iter().map(|i| i.code.as_str()).collect();
    codes.sort();
    assert_eq!(codes, vec!["negative-duration", "orphan-span"]);
}

#[test]
fn validate_spans_detects_parent_cycles() {
    let (_, issues) = validate_spans(&[
        span("x", 1).parent("y").build(),
        span("y", 2).parent("x").build(),
    ]);
    assert!(issues.iter().any(|i| i.code == TraceIssueCode::CycleDetected));
}

#[test]
fn validate_spans_reports_an_empty_trace() {
    let codes: Vec<&str> =
        validate_spans(&[]).1.iter().map(|i| i.code.as_str()).collect();
    assert_eq!(codes, vec!["empty-trace"]);
}

#[test]
fn compute_totals_counts_kinds_errors_tokens_and_duration() {
    let spans = vec![
        span("root", 1000).end(2000).kind(SpanKind::Agent).build(),
        span("llm1", 1100)
            .end(1500)
            .kind(SpanKind::Llm)
            .parent("root")
            .usage(SpanUsage {
                input: Some(100),
                output: Some(50),
                total_tokens: Some(150),
                cost: Some(0.25),
                ..Default::default()
            })
            .build(),
        span("tool1", 1600)
            .end(1900)
            .kind(SpanKind::Tool)
            .parent("root")
            .status(SpanStatus::Error)
            .build(),
    ];
    let totals = compute_totals(&spans, None, None);
    assert_eq!(totals.span_count, 3);
    assert_eq!(totals.llm_calls, 1);
    assert_eq!(totals.tool_calls, 1);
    assert_eq!(totals.errors, 1);
    assert_eq!(totals.input_tokens, 100);
    assert_eq!(totals.output_tokens, 50);
    assert_eq!(totals.total_tokens, 150);
    assert_eq!(totals.cost, 0.25);
    assert_eq!(totals.duration_ms, 1000);
    // root agent (500ms) is an envelope and must not be double-counted;
    // work = llm 400 + tool 300.
    assert_eq!(totals.busy_ms, 700);
}

#[test]
fn compute_totals_counts_overlapping_work_once() {
    let spans = vec![
        span("a", 0).end(1000).kind(SpanKind::Tool).build(),
        span("b", 500).end(1500).kind(SpanKind::Tool).build(),
        span("c", 1500).end(2000).kind(SpanKind::Tool).build(),
        span("root", 0).end(2000).kind(SpanKind::Agent).build(),
    ];
    assert_eq!(compute_totals(&spans, None, None).busy_ms, 2000);
}

#[test]
fn compute_totals_fills_total_tokens_from_input_and_output() {
    let totals = compute_totals(
        &[span("l", 1)
            .kind(SpanKind::Llm)
            .usage(SpanUsage { input: Some(10), output: Some(5), ..Default::default() })
            .build()],
        None,
        None,
    );
    assert_eq!(totals.total_tokens, 15);
}

#[test]
fn compute_totals_leaves_duration_zero_for_a_point_span() {
    assert_eq!(compute_totals(&[span("p", 5).end(5).build()], None, None).duration_ms, 0);
}

#[test]
fn refresh_trace_recomputes_ended_at_and_totals() {
    let trace = Trace {
        id: "t".to_string(),
        name: "t".to_string(),
        cwd: None,
        model: None,
        provider: None,
        started_at: 1000,
        ended_at: None,
        source: Default::default(),
        spans: tree(),
        links: Vec::new(),
        issues: Vec::new(),
        totals: Default::default(),
    };
    let refreshed = refresh_trace(trace);
    assert_eq!(refreshed.ended_at, Some(2000));
    assert_eq!(refreshed.totals.span_count, 4);
}

#[test]
fn ancestors_walk_up_nearest_first() {
    let spans = tree();
    let by_id: HashMap<String, Span> =
        spans.iter().map(|s| (s.id.clone(), s.clone())).collect();
    let b1 = by_id.get("b1").unwrap();
    let ids: Vec<&str> = ancestors_of(b1, &by_id).iter().map(|s| s.id.as_str()).collect();
    assert_eq!(ids, vec!["b", "root"]);
}

#[test]
fn subtree_collects_self_and_descendants() {
    let spans = tree();
    let ids: Vec<&str> = subtree_of("b", &spans).iter().map(|s| s.id.as_str()).collect();
    assert_eq!(ids, vec!["b", "b1"]);
}

#[test]
fn a_deep_chain_does_not_overflow_the_stack() {
    // The real store has a 1,206-entry chain; the port must survive that and more.
    let mut spans = vec![span("n0", 0).kind(SpanKind::Agent).build()];
    for i in 1..5000 {
        let parent = format!("n{}", i - 1);
        spans.push(span(&format!("n{i}"), i as i64).parent(&parent).build());
    }
    let forest = build_forest(&spans);
    let flat = flatten_forest(&forest);
    assert_eq!(flat.len(), 5000);
    assert_eq!(flat[4999].depth, 4999);
}
