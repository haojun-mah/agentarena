//! `agentarena-core` — the canonical agent-trace model, in Rust.
//!
//! This crate is the port of `packages/schema` and `packages/pi-trace` plus the
//! incremental JSONL parser the native proof of concept proved out. It has no
//! transport and no UI: the TUI binary and the `--serve` HTTP server both sit on
//! top of it, which is the point of the hybrid verdict in `RUST-FEASIBILITY.md`.
//!
//! Modules:
//!
//! * [`model`]  — `Span`, `Trace`, `TraceTotals`: the wire contract with the TS viewer.
//! * [`tree`]   — forest/timeline/graph projections, validation, totals (port of `tree.ts`).
//! * [`ids`]    — content-stable span ids (port of `ids.ts`).
//! * [`session`] — incremental pi session JSONL parser and `Store` (scan/merge/prune).
//! * [`adapt`]  — pi session → trace (port of `pi-trace/src/adapt.ts`).
//! * [`discover`] — session file discovery (port of `pi-trace/src/discover.ts`).
//! * [`resolve`] — session/trace resolution: turn/step projection (the data-model fix).
//! * [`orca`]   — the Orca roster poller (subprocess, CLI contract only).

pub mod adapt;
pub mod discover;
pub mod ids;
pub mod model;
pub mod orca;
pub mod resolve;
pub mod session;
pub mod tree;

pub use model::{
    Harness, Millis, Span, SpanContent, SpanKind, SpanStatus, SpanUsage, Trace, TraceIssue,
    TraceTotals,
};
pub use session::{Entry, Role, Session, Store};
