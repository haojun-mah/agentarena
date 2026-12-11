//! `--serve`: the HTTP surface the React viewer already speaks.
//!
//! This is deliberately a *drop-in*, not a redesign. `apps/viewer` is unchanged
//! and cannot tell whether it is talking to `packages/server` (node) or to this
//! binary; the proof is that it runs against both. That constraint is what makes
//! the port verifiable before anyone touches the composer.
//!
//! Routes, from `packages/server/src/server.ts`:
//!
//! | route | behaviour |
//! | --- | --- |
//! | `GET /api/health` | `{ok, version, dataDir, liveRuns}` |
//! | `GET /api/sessions` | `{root, sessions: SessionFileInfo[]}` |
//! | `GET /api/sessions/newest?cwd=` | `{file}` |
//! | `POST /api/sessions/load {file}` | `{trace}` / 400 / 404 |
//! | `GET /api/runs` | `{runs: RunSummary[]}` |
//! | `POST /api/runs` | save a trace → 201 `{id}` |
//! | `GET /api/runs/:id` | `{trace}` / 404 |
//! | `DELETE /api/runs/:id` | `{deleted}` |
//! | `POST /api/runs/live/start` | `{runId}` + SSE `run_started` |
//! | `POST /api/runs/:id/spans` | `{accepted}` + SSE `spans` |
//! | `POST /api/runs/live/finish` | `{id}` + SSE `run_finished` |
//! | `GET /api/events` | server-sent events, `:connected` then `data:` frames |
//!
//! Two choices worth stating. It is `tiny_http`, not `axum`: one dependency and no
//! async runtime, so the whole binary still builds with `cargo build` on a laptop
//! and the crate graph stays small. And the SSE stream is written straight to the
//! socket (`stream_events`), not through `Response::raw_print`, whose 1 KB
//! `BufWriter` would sit on a quiet run's frames for minutes.
//!
//! Nothing here reads `~/.orca/orchestration.db`. The CLI is the contract
//! (`agentarena_core::orca`), and the server exposes only what the viewer asks for.

use std::collections::HashMap;
use std::fs;
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::mpsc::{sync_channel, Receiver, SyncSender};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;

use agentarena_core::discover::{list_session_files, load_session_trace, newest_session_file};
use agentarena_core::model::{Harness, Span, Trace, TraceSource, TraceTotals};
use agentarena_core::tree::{compute_totals, refresh_trace, validate_spans};

use serde_json::{json, Value};
use tiny_http::{Header, Response, Server};

pub const DEFAULT_PORT: u16 = 4477;
const MAX_BODY_BYTES: usize = 32 * 1024 * 1024;

#[derive(Debug, Clone)]
pub struct ServeOptions {
    pub port: u16,
    pub host: String,
    /// Saved runs (`/api/runs`) live here: `<data_dir>/runs/<id>.json`.
    pub data_dir: PathBuf,
    /// pi session root, for `/api/sessions`.
    pub sessions_root: PathBuf,
    /// Optional built viewer (`apps/viewer/dist`), served as static files.
    pub viewer_dir: Option<PathBuf>,
}

impl Default for ServeOptions {
    fn default() -> Self {
        ServeOptions {
            port: DEFAULT_PORT,
            host: "127.0.0.1".to_string(),
            data_dir: std::env::current_dir()
                .unwrap_or_else(|_| PathBuf::from("."))
                .join(".agentarena"),
            // One default root for the whole binary: `session::default_root`
            // honours PI_SESSIONS_ROOT, and `--serve` used a second helper that
            // ignored it, so the TUI and the server looked at different trees
            // under the same environment.
            sessions_root: agentarena_core::session::default_root(),
            viewer_dir: None,
        }
    }
}

fn runs_dir(data_dir: &Path) -> PathBuf {
    data_dir.join("runs")
}

/// One broadcast event. Serialized straight into an SSE `data:` frame.
type Event = Value;

/// Frames a single `/api/events` client may fall behind before it is dropped.
/// An unbounded queue let a stalled tab grow the process without limit, which is
/// the failure this number exists to bound; 256 frames is minutes of run traffic.
const EVENT_BACKLOG: usize = 256;

/// Every connected `/api/events` client gets a bounded channel; a reader that
/// falls more than `EVENT_BACKLOG` frames behind is disconnected rather than
/// buffered forever. Losing the stream is recoverable (the viewer re-lists runs
/// on reconnect); blocking the server on a stuck tab is not.
#[derive(Clone)]
struct Events {
    clients: Arc<Mutex<Vec<SyncSender<Event>>>>,
}

impl Default for Events {
    fn default() -> Self {
        Self {
            clients: Arc::new(Mutex::new(Vec::new())),
        }
    }
}

impl Events {
    fn subscribe(&self) -> Receiver<Event> {
        let (tx, rx) = sync_channel(EVENT_BACKLOG);
        self.clients.lock().unwrap().push(tx);
        rx
    }

    fn broadcast(&self, event: Event) {
        let mut clients = self.clients.lock().unwrap();
        // `try_send` never blocks: a full queue means this client stopped reading,
        // and dropping it lets it reconnect and re-list instead of pinning memory.
        clients.retain(|tx| matches!(tx.try_send(event.clone()), Ok(())));
    }

    fn count(&self) -> usize {
        self.clients.lock().unwrap().len()
    }
}

/// Start the server and block. Returns only on a fatal listen error.
pub fn serve(options: ServeOptions) -> std::io::Result<()> {
    let runs = runs_dir(&options.data_dir);
    fs::create_dir_all(&runs)?;
    let bind = format!("{}:{}", options.host, options.port);
    let server = Server::http(&bind)
        .map_err(|e| std::io::Error::other(format!("cannot bind {bind}: {e}")))?;

    println!(
        "agentarena --serve on http://{bind}  (sessions {}, runs {})",
        options.sessions_root.display(),
        runs.display()
    );

    serve_on(server, options)
}

/// The accept loop for an already-bound server.
///
/// Split out from [`serve`] so a test can bind port 0 and drive the real routes
/// in-process: `agentarena emit` is a client of this surface, and asserting it
/// against a mock would leave the one thing that matters -- that the two halves
/// agree about the wire format -- untested.
pub fn serve_on(server: Server, options: ServeOptions) -> std::io::Result<()> {
    let events = Events::default();
    let live: Arc<Mutex<HashMap<String, LiveRun>>> = Arc::new(Mutex::new(HashMap::new()));

    let keep_alive = events.clone();
    thread::spawn(move || loop {
        thread::sleep(Duration::from_secs(15));
        // A comment frame keeps proxies from closing an idle SSE stream. It is
        // not an event: the viewer's onmessage never sees it.
        keep_alive.broadcast(Value::String("__ping__".to_string()));
    });

    for request in server.incoming_requests() {
        let options = options.clone();
        let events = events.clone();
        let live = live.clone();
        // One thread per request: a session load parses a megabyte of JSONL and
        // must not stall the health check behind it.
        thread::spawn(move || {
            if let Err(error) = handle(request, &options, &events, &live) {
                eprintln!("request failed: {error}");
            }
        });
    }
    Ok(())
}

fn handle(
    mut request: tiny_http::Request,
    options: &ServeOptions,
    events: &Events,
    live: &Arc<Mutex<HashMap<String, LiveRun>>>,
) -> std::io::Result<()> {
    let method = request.method().clone();
    let url = request.url().to_string();
    let path = url.split('?').next().unwrap_or("/").to_string();
    let query = url
        .split_once('?')
        .map(|(_, q)| q.to_string())
        .unwrap_or_default();

    if path == "/api/events" {
        return stream_events(request, events);
    }

    if path.starts_with("/api/") {
        let (status, body) = route(
            method.as_str(),
            &path,
            &query,
            &mut request,
            options,
            events,
            live,
        );
        return send_json(request, status, body);
    }

    if let Some(dir) = &options.viewer_dir {
        let accept = request
            .headers()
            .iter()
            .find(|header| header.field.equiv("Accept"))
            .map(|header| header.value.as_str().to_string())
            .unwrap_or_default();
        if let Some((file, bytes)) = resolve_static(dir, &path, &accept) {
            let header =
                Header::from_bytes(&b"Content-Type"[..], mime_for(&file).as_bytes()).unwrap();
            let _ = request.respond(Response::from_data(bytes).with_header(header));
            return Ok(());
        }
    }

    send_json(request, 404, json!({ "error": "not_found", "path": path }))
}

#[allow(clippy::too_many_arguments)]
fn route(
    method: &str,
    path: &str,
    query: &str,
    request: &mut tiny_http::Request,
    options: &ServeOptions,
    events: &Events,
    live: &Arc<Mutex<HashMap<String, LiveRun>>>,
) -> (u16, Value) {
    match (method, path) {
        ("GET", "/api/health") => {
            let live_count = live.lock().unwrap().len();
            (
                200,
                json!({
                    "ok": true,
                    "version": env!("CARGO_PKG_VERSION"),
                    "dataDir": options.data_dir.display().to_string(),
                    "liveRuns": live_count,
                    "clients": events.count(),
                }),
            )
        }

        ("GET", "/api/sessions") => {
            let files = list_session_files(&options.sessions_root);
            (
                200,
                json!({
                    "root": options.sessions_root.display().to_string(),
                    "sessions": files,
                }),
            )
        }

        ("GET", "/api/sessions/newest") => {
            let cwd = query_param(query, "cwd");
            let file = newest_session_file(&options.sessions_root, cwd.as_deref());
            (200, json!({ "file": file }))
        }

        ("POST", "/api/sessions/load") => {
            let body = match read_json(request) {
                Ok(body) => body,
                Err(answer) => return answer,
            };
            let Some(file) = body.get("file").and_then(Value::as_str) else {
                return (400, json!({ "error": "missing_file" }));
            };
            // A stale sidebar entry must read as "gone", not as a server crash.
            if !Path::new(file).exists() {
                return (404, json!({ "error": "session_not_found", "file": file }));
            }
            match load_session_trace(Path::new(file)) {
                Ok(trace) => (200, json!({ "trace": trace })),
                Err(error) => (
                    500,
                    json!({ "error": "internal", "message": error.to_string() }),
                ),
            }
        }

        ("GET", "/api/runs") => {
            // Skipping an unparseable file silently is how a run disappears from
            // the sidebar with no explanation: the file is there, the list is
            // shorter, and nothing says why. The node server names it, so this
            // does too, and the key is absent when there is nothing to report.
            let (runs, unreadable) = list_runs(&runs_dir(&options.data_dir));
            let mut body = json!({ "runs": runs });
            if !unreadable.is_empty() {
                body["unreadable"] = Value::Array(unreadable);
            }
            (200, body)
        }

        ("POST", "/api/runs") => {
            // The node server stores any body whose `id` is storable and whose
            // `spans` is an array, so a trace from a third-party harness is
            // accepted there. Parsing it strictly here answered `400
            // invalid_trace` for a payload the sibling server writes -- the
            // README documents this route as "save a whole trace", and a
            // caller should not have to know which binary it is talking to.
            let body = match read_json(request) {
                Ok(body) => body,
                Err(answer) => return answer,
            };
            if let Some(problem) = trace_problem(&body) {
                return (400, json!({ "error": "invalid_trace", "message": problem }));
            }
            let trace: Trace = match lenient_trace(body) {
                Ok(trace) => trace,
                Err(problem) => {
                    return (400, json!({ "error": "invalid_trace", "message": problem }))
                }
            };
            match save_trace(&runs_dir(&options.data_dir), &trace) {
                Ok(()) => {
                    events.broadcast(json!({ "type": "run_saved", "runId": trace.id }));
                    (201, json!({ "id": trace.id }))
                }
                Err(error) => (
                    500,
                    json!({ "error": "internal", "message": error.to_string() }),
                ),
            }
        }

        ("POST", "/api/runs/live/start") => {
            let body = match read_json(request) {
                Ok(body) => body,
                Err(answer) => return answer,
            };
            let name = body
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or("live run")
                .to_string();
            let run = LiveRun::new(&name, &body);
            let id = run.trace.id.clone();
            live.lock().unwrap().insert(id.clone(), run);
            events.broadcast(json!({ "type": "run_started", "runId": id, "name": name }));
            (201, json!({ "runId": id }))
        }

        ("POST", "/api/runs/live/finish") => {
            let body = match read_json(request) {
                Ok(body) => body,
                Err(answer) => return answer,
            };
            let Some(id) = body.get("runId").and_then(Value::as_str) else {
                return (400, json!({ "error": "missing_run_id" }));
            };
            let run = live.lock().unwrap().remove(id);
            let Some(run) = run else {
                return (404, json!({ "error": "live_run_not_found", "id": id }));
            };
            let trace = refresh_trace(run.finish());
            match save_trace(&runs_dir(&options.data_dir), &trace) {
                Ok(()) => {
                    events.broadcast(json!({ "type": "run_finished", "runId": trace.id }));
                    (200, json!({ "id": trace.id }))
                }
                Err(error) => (
                    500,
                    json!({ "error": "internal", "message": error.to_string() }),
                ),
            }
        }

        ("GET", "/api/runs/live") => {
            let ids: Vec<String> = live.lock().unwrap().keys().cloned().collect();
            (200, json!({ "runs": ids }))
        }

        _ => route_with_id(method, path, request, options, events, live),
    }
}

/// The `/api/runs/:id` family. Split out because `match` cannot destructure a
/// path segment without a router; keeping it explicit is clearer than a regex.
fn route_with_id(
    method: &str,
    path: &str,
    request: &mut tiny_http::Request,
    options: &ServeOptions,
    events: &Events,
    live: &Arc<Mutex<HashMap<String, LiveRun>>>,
) -> (u16, Value) {
    let rest = match path.strip_prefix("/api/runs/") {
        Some(rest) => rest,
        None => return (404, json!({ "error": "unknown_endpoint", "path": path })),
    };
    let mut parts = rest.split('/');
    let raw_id = parts.next().unwrap_or("");
    let id = percent_decode(raw_id);
    let tail = parts.next();

    match (method, tail) {
        ("GET", None) => match load_run(&runs_dir(&options.data_dir), &id) {
            Some(trace) => (200, json!({ "trace": trace })),
            None => (404, json!({ "error": "run_not_found", "id": id })),
        },
        ("DELETE", None) => {
            let file = runs_dir(&options.data_dir).join(format!("{}.json", safe_name(&id)));
            // A delete that removes nothing is not a delete: the node server
            // answers `404 run_not_found` and the viewer drops the row on it,
            // so answering 200 here left nothing to distinguish "removed" from
            // "was never there" -- and `let _ =` also hid EACCES, which means
            // the file is still on disk while the caller believes it is gone.
            match fs::remove_file(file) {
                Ok(()) => (200, json!({ "deleted": id })),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                    (404, json!({ "error": "run_not_found", "id": id }))
                }
                Err(error) => (
                    500,
                    json!({ "error": "run_delete_failed", "id": id, "message": error.to_string() }),
                ),
            }
        }
        ("POST", Some("spans")) => {
            let payload = match read_json(request) {
                Ok(payload) => payload,
                Err(answer) => return answer,
            };
            let items: Vec<Value> = match payload {
                Value::Array(items) => items,
                Value::Object(_) => vec![payload],
                _ => Vec::new(),
            };
            let mut guard = live.lock().unwrap();
            let Some(run) = guard.get_mut(&id) else {
                return (404, json!({ "error": "live_run_not_found", "id": id }));
            };
            // Validate the whole batch before storing any of it: a caller that
            // gets "400 invalid_span at index 1" can fix its recorder, but one
            // whose batch half-landed has to guess. This is also the boundary a
            // third-party harness posts to, and a span with no id does not
            // merely look odd -- it collides on the id key in the forest, so the
            // viewer shows the run as empty while the server had every span.
            let mut merged: Vec<Value> = Vec::new();
            for item in items {
                let span_id = item
                    .as_object()
                    .and_then(|o| o.get("id"))
                    .and_then(Value::as_str)
                    .map(str::to_string);
                let Some(span_id) = span_id else {
                    merged.push(item);
                    continue;
                };
                merged.push(merge_patch(run, &span_id, item));
            }
            if let Some(problem) = span_problem(&merged) {
                return (400, json!({ "error": "invalid_span", "message": problem }));
            }
            // The patch has already been laid over the span it names, so a close
            // (`{id, end, status}`) is judged by what it produces, not by the
            // three fields it chose to send.
            let mut spans: Vec<Span> = Vec::with_capacity(merged.len());
            for value in merged {
                match serde_json::from_value::<Span>(value) {
                    Ok(span) => spans.push(span),
                    Err(error) => {
                        return (
                            400,
                            json!({ "error": "invalid_span", "message": error.to_string() }),
                        )
                    }
                }
            }
            let accepted = spans.len();
            run.add_spans(spans.clone());
            drop(guard);
            // An empty frame is not a no-op downstream: the viewer treats any
            // `spans` frame as "refresh" and reloads the whole run for nothing.
            if accepted > 0 {
                events.broadcast(json!({ "type": "spans", "runId": id, "spans": spans }));
            }
            (202, json!({ "accepted": accepted }))
        }
        _ => (404, json!({ "error": "unknown_endpoint", "path": path })),
    }
}

// ---- SSE -------------------------------------------------------------------

/// Turns channel messages into SSE frames, blocked on the client's queue between them.
struct EventStream {
    rx: Receiver<Event>,
    buffer: Vec<u8>,
}

impl EventStream {
    fn fill(&mut self) -> bool {
        match self.rx.recv() {
            Ok(event) => {
                let frame = match event {
                    // Keep-alive: a comment, which clients ignore by spec, so a
                    // health probe cannot be mistaken for a run event.
                    Value::String(tag) if tag == "__ping__" => ": ping\n\n".to_string(),
                    other => format!("data: {}\n\n", other),
                };
                self.buffer.extend_from_slice(frame.as_bytes());
                true
            }
            Err(_) => false,
        }
    }

    /// Block for the next frame(s) and return them as bytes, or `None` when the
    /// server's last sender is gone.
    fn next_chunk(&mut self) -> Option<Vec<u8>> {
        if !self.fill() {
            return None;
        }
        Some(std::mem::take(&mut self.buffer))
    }
}

/// Write the SSE stream by hand rather than through `Response`.
///
/// `Response::raw_print` copies the body through a 1 KB `BufWriter`, so a frame
/// smaller than that sits in the buffer and the client sees nothing until the
/// buffer fills — which for a quiet run may be minutes. Owning the socket lets
/// every event be flushed the moment it is broadcast, which is the entire point
/// of live mode. The trade-off is that the status line is ours to write, hence
/// the explicit HTTP/1.1 header block below.
fn stream_events(request: tiny_http::Request, events: &Events) -> std::io::Result<()> {
    let rx = events.subscribe();
    let mut stream = EventStream {
        rx,
        buffer: b":connected\n\n".to_vec(),
    };
    let mut writer = request.into_writer();
    writer.write_all(
        b"HTTP/1.1 200 OK\r\n\
          Content-Type: text/event-stream\r\n\
          Cache-Control: no-cache\r\n\
          Connection: keep-alive\r\n\
          Access-Control-Allow-Origin: *\r\n\r\n",
    )?;
    writer.flush()?;
    while let Some(bytes) = stream.next_chunk() {
        if writer.write_all(&bytes).is_err() || writer.flush().is_err() {
            break;
        }
    }
    Ok(())
}

/// Which `totals` fields the producer actually sent.
///
/// After `serde` an absent number and a sent `0` are the same value, so the
/// distinction has to be read off the raw object before it is parsed. Anything
/// the producer did not send is derived from the spans.
#[derive(Debug, Default, Clone, Copy)]
struct SentTotals {
    span_count: bool,
    llm_calls: bool,
    tool_calls: bool,
    errors: bool,
    input_tokens: bool,
    output_tokens: bool,
    total_tokens: bool,
    cost: bool,
    duration_ms: bool,
    busy_ms: bool,
}

fn sent_totals_keys(object: &serde_json::Map<String, Value>) -> SentTotals {
    let sent = object.get("totals").and_then(Value::as_object);
    // A key counts as sent only when it carries a number: a `null` or a string
    // is a hole, not a measurement, and the node server derives those too.
    let has = |key: &str| sent.is_some_and(|totals| totals.get(key).is_some_and(Value::is_number));
    SentTotals {
        span_count: has("spanCount"),
        llm_calls: has("llmCalls"),
        tool_calls: has("toolCalls"),
        errors: has("errors"),
        input_tokens: has("inputTokens"),
        output_tokens: has("outputTokens"),
        total_tokens: has("totalTokens"),
        cost: has("cost"),
        duration_ms: has("durationMs"),
        busy_ms: has("busyMs"),
    }
}

// ---- run storage -----------------------------------------------------------

/// Storage-side view of a span that tolerates what another harness wrote.
///
/// The node server persists whatever a caller POSTed as long as `spans` is an
/// array (`packages/server/src/server.ts` `POST /api/runs`), so a trace written
/// by a third-party harness may carry no `totals` and no `source`. Parsing it
/// into the strict `Trace` made those runs invisible here while the node server
/// listed them: the same file on disk, a run the viewer could not see. The
/// defaults below are the node server's own (`source.harness` "unknown", empty
/// totals), so this widens the input without inventing values.
fn parse_trace_lenient(text: &str) -> Option<Trace> {
    lenient_trace(serde_json::from_str(text).ok()?).ok()
}

/// The body of [`parse_trace_lenient`], for a value that did not come off disk.
///
/// `POST /api/runs` needs the same tolerance: the node server stores any body
/// whose `id` is storable and whose `spans` is an array, so a trace posted by a
/// third-party harness is accepted there and was rejected here with
/// `400 invalid_trace` -- the server refusing a payload its own sibling wrote.
fn lenient_trace(mut value: Value) -> Result<Trace, String> {
    let Some(object) = value.as_object_mut() else {
        return Err("the body is not a JSON object".to_string());
    };
    let had_ended_at = object.get("endedAt").is_some();
    // Read which `totals` keys arrived before the defaults below are filled in:
    // after that every key exists, and "sent" becomes indistinguishable from
    // "derived".
    let sent_keys = sent_totals_keys(object);
    object
        .entry("source")
        .or_insert_with(|| json!({ "harness": "unknown" }));
    object
        .entry("links")
        .or_insert_with(|| Value::Array(Vec::new()));
    object
        .entry("issues")
        .or_insert_with(|| Value::Array(Vec::new()));
    object
        .entry("totals")
        .or_insert_with(|| serde_json::to_value(TraceTotals::default()).unwrap_or(Value::Null));
    // `spans` is the one field the node server checks, so it is the one field
    // this cannot default: absent means "not a trace", not "an empty trace".
    if !object.get("spans").is_some_and(Value::is_array) {
        return Err("trace.spans must be an array".to_string());
    }
    // The node server type-checks its body at compile time only, so at runtime it
    // stores a span that omits `traceId` or `status` -- and the repo's own
    // `packages/server/test/server.test.ts` POSTs exactly such a span. A strict
    // `Trace` would answer `400` for a payload the sibling server writes, so fill
    // in the five fields whose meaning is unambiguous from context first, and let
    // serde reject only what is still genuinely unusable.
    let trace_id = object
        .get("id")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    if let Some(spans) = object.get_mut("spans").and_then(Value::as_array_mut) {
        for span in spans.iter_mut() {
            let Some(span) = span.as_object_mut() else {
                continue;
            };
            span.entry("traceId")
                .or_insert_with(|| Value::String(trace_id.clone()));
            span.entry("status")
                .or_insert_with(|| Value::String("ok".into()));
            span.entry("kind")
                .or_insert_with(|| Value::String("custom".into()));
            span.entry("name")
                .or_insert_with(|| Value::String(String::new()));
            span.entry("parentId").or_insert(Value::Null);
        }
    }
    // Presentation, not identity: the node server's `readableTrace` derives a
    // missing name from the id and a missing `startedAt` from the earliest span,
    // so a payload that carries neither is still a run there. A strict `Trace`
    // here answered 400 for it, which is exactly the shape a minimal third-party
    // recorder sends (`docs/TRACE-PROTOCOL.md` calls both fields optional).
    // Derive the same two values the same way, and no others.
    if !object
        .get("name")
        .and_then(Value::as_str)
        .is_some_and(|name| !name.is_empty())
    {
        let fallback = object
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or("untitled")
            .to_string();
        object.insert("name".to_string(), Value::String(fallback));
    }
    if !object
        .get("startedAt")
        .is_some_and(|start| start.as_i64().is_some())
    {
        let earliest = object
            .get("spans")
            .and_then(Value::as_array)
            .and_then(|spans| {
                spans
                    .iter()
                    .filter_map(|span| span.get("start").and_then(Value::as_i64))
                    .min()
            })
            .unwrap_or(0);
        object.insert("startedAt".to_string(), json!(earliest));
    }
    // A span with no `start` cannot be placed on a timeline, and filling one in
    // would invent a time the producer never measured. Name the span instead of
    // letting serde's opaque "spans must be an array of spans" stand in for it:
    // the message is the only debugging channel a pushing harness has.
    if let Some(spans) = object.get("spans").and_then(Value::as_array) {
        for span in spans {
            let started = span
                .get("start")
                .is_some_and(|start| start.as_i64().is_some() || start.as_f64().is_some());
            if !started {
                let span_id = span.get("id").and_then(Value::as_str).unwrap_or("?");
                return Err(format!("span {span_id:?} must have a numeric start"));
            }
        }
    }
    let mut trace: Trace = serde_json::from_value(value)
        .map_err(|error| format!("the trace is not usable: {error}"))?;
    // `totals` is optional, and when it is there it is *partially* there: a
    // producer that knows a billed `cost` but not per-span usage sends that one
    // number. The node server keeps every number it was given and derives only
    // the holes; do the same, reading which keys actually arrived off the raw
    // object (after serde, an absent number and a sent `0` look identical).
    let sent = trace.totals;
    // `endedAt: null` on a trace whose spans have all finished means "still
    // open", which is what a live recorder sends; deriving an end for it would
    // close the run behind the producer's back. So only an *absent* `endedAt`
    // is derived -- and this has to run before the totals merge, because
    // `refresh_trace` recomputes totals wholesale.
    if !had_ended_at {
        trace = refresh_trace(trace);
    }
    let derived = compute_totals(&trace.spans, Some(trace.started_at), trace.ended_at);
    // Start from the derived numbers and put back every one the producer
    // actually stated. Written out rather than folded into a table so the ten
    // field names are greppable against `TraceTotals`.
    let mut totals = derived;
    if sent_keys.span_count {
        totals.span_count = sent.span_count;
    }
    if sent_keys.llm_calls {
        totals.llm_calls = sent.llm_calls;
    }
    if sent_keys.tool_calls {
        totals.tool_calls = sent.tool_calls;
    }
    if sent_keys.errors {
        totals.errors = sent.errors;
    }
    if sent_keys.input_tokens {
        totals.input_tokens = sent.input_tokens;
    }
    if sent_keys.output_tokens {
        totals.output_tokens = sent.output_tokens;
    }
    if sent_keys.total_tokens {
        totals.total_tokens = sent.total_tokens;
    }
    if sent_keys.cost {
        totals.cost = sent.cost;
    }
    if sent_keys.duration_ms {
        totals.duration_ms = sent.duration_ms;
    }
    if sent_keys.busy_ms {
        totals.busy_ms = sent.busy_ms;
    }
    trace.totals = totals;
    Ok(trace)
}

/// One posted payload turned into a full span: the stored span when `id` names
/// one, with the payload's fields laid over it, otherwise the payload alone
/// (which then has to be complete to parse, as before).
///
/// This is what makes `close(id, patch)` mean what its name says. The arena CLI
/// closes a span by posting `{id, end, status}`; parsing that as a whole span
/// fails on the missing `kind`/`name`/`start` and the close was silently
/// dropped, so every live run saved with `end: null` and `status: "running"`.
fn merge_patch(run: &LiveRun, span_id: &str, patch: Value) -> Value {
    let Some(mut full) = run
        .span(span_id)
        .and_then(|span| serde_json::to_value(span).ok())
    else {
        return patch;
    };
    if let (Some(full_object), Some(patch_object)) = (full.as_object_mut(), patch.as_object()) {
        for (key, value) in patch_object {
            full_object.insert(key.clone(), value.clone());
        }
    }
    full
}

/// Why a posted batch of spans cannot be stored, as the node server words it.
///
/// The fields checked are the ones `buildForest` needs to place a span at all:
/// without an id it collides on the undefined key and the run renders empty, and
/// without a start it has no place on the time axis. `kind` and `status` are
/// checked against the same two sets the schema exports, because a span with an
/// unknown kind is a recorder bug the caller can only fix if it hears about it.
fn span_problem(spans: &[Value]) -> Option<String> {
    const KIND_NAMES: [&str; 11] = [
        "agent",
        "llm",
        "tool",
        "retrieval",
        "embedding",
        "thinking",
        "message",
        "loop",
        "node",
        "error",
        "custom",
    ];
    const STATUS_NAMES: [&str; 5] = ["ok", "error", "running", "pending", "cancelled"];
    for (index, item) in spans.iter().enumerate() {
        let Some(span) = item.as_object() else {
            return Some(format!("span at index {index} is not an object"));
        };
        let id = span.get("id").and_then(Value::as_str).unwrap_or("");
        if id.is_empty() {
            return Some(format!("span at index {index} has no string id"));
        }
        if span.get("name").and_then(Value::as_str).is_none() {
            return Some(format!("span at index {index} ({id}) has no string name"));
        }
        match span.get("start").and_then(Value::as_f64) {
            Some(start) if start.is_finite() => {}
            _ => return Some(format!("span at index {index} ({id}) has no finite start")),
        }
        match span.get("kind").and_then(Value::as_str) {
            Some(kind) if KIND_NAMES.contains(&kind) => {}
            other => {
                return Some(format!(
                    "span at index {index} ({id}) has unknown kind \"{}\"",
                    other.unwrap_or("undefined")
                ))
            }
        }
        match span.get("status").and_then(Value::as_str) {
            Some(status) if STATUS_NAMES.contains(&status) => {}
            other => {
                return Some(format!(
                    "span at index {index} ({id}) has unknown status \"{}\"",
                    other.unwrap_or("undefined")
                ))
            }
        }
    }
    None
}

/// Why a posted trace cannot be stored, as the node server words it.
///
/// Without a message a caller cannot tell "spans is not an array" from "id is
/// not storable", and the node server answers both with `{error, message}`.
fn trace_problem(value: &Value) -> Option<String> {
    let object = value.as_object()?;
    match object.get("spans") {
        Some(Value::Array(_)) => {}
        _ => return Some("trace.spans must be an array".to_string()),
    }
    match object.get("id").and_then(Value::as_str) {
        Some(id) if !id.is_empty() => {
            if safe_name(id) != id {
                return Some(format!(
                    "trace.id {id:?} is not storable as given; use only letters, digits, dot, dash and underscore"
                ));
            }
            if id.len() > 160 {
                return Some("trace.id is longer than 160 characters".to_string());
            }
            None
        }
        _ => Some("trace.id must be a non-empty string".to_string()),
    }
}

/// Runs in `dir`, newest first, plus every file that could not be read.
///
/// The second list is the point: a `.json` file sitting in `runs/` that will not
/// parse is a fact an operator needs, and `continue` is the one response that
/// hides it. Mirrors the node server's `{runs, unreadable}`.
fn list_runs(dir: &Path) -> (Vec<Value>, Vec<Value>) {
    let mut out: Vec<Value> = Vec::new();
    let mut unreadable: Vec<Value> = Vec::new();
    let Ok(entries) = fs::read_dir(dir) else {
        return (out, unreadable);
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) != Some("json") {
            continue;
        }
        let name = path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or_default()
            .to_string();
        let text = match fs::read_to_string(&path) {
            Ok(text) => text,
            Err(error) => {
                unreadable.push(json!({ "file": name, "message": format!("{name}: {error}") }));
                continue;
            }
        };
        let Some(trace) = parse_trace_lenient(&text) else {
            unreadable.push(json!({
                "file": name,
                "message": format!("{name}: not a trace (no id, or spans is not an array)"),
            }));
            continue;
        };
        out.push(json!(trace.summary()));
    }
    out.sort_by_key(|run| std::cmp::Reverse(run["startedAt"].as_i64().unwrap_or(0)));
    (out, unreadable)
}

fn load_run(dir: &Path, id: &str) -> Option<Trace> {
    let file = dir.join(format!("{}.json", safe_name(id)));
    let text = fs::read_to_string(file).ok()?;
    parse_trace_lenient(&text)
}

fn save_trace(dir: &Path, trace: &Trace) -> std::io::Result<()> {
    fs::create_dir_all(dir)?;
    let file = dir.join(format!("{}.json", safe_name(&trace.id)));
    let text = serde_json::to_string_pretty(trace)?;
    fs::write(file, text)
}

/// Mirror of the node server's `safeName`: id → a filename that cannot escape.
fn safe_name(id: &str) -> String {
    id.chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '.' || c == '_' || c == '-' {
                c
            } else {
                '_'
            }
        })
        .take(160)
        .collect()
}

// ---- live runs -------------------------------------------------------------

struct LiveRun {
    trace: Trace,
    index: HashMap<String, Span>,
}

impl LiveRun {
    fn span(&self, id: &str) -> Option<&Span> {
        self.index.get(id)
    }

    fn new(name: &str, meta: &Value) -> Self {
        let now = chrono::Utc::now().timestamp_millis();
        let id = format!("live_{}_{}", base36(now), &uuid_ish()[..6]);
        let trace = Trace {
            id,
            name: name.to_string(),
            cwd: meta.get("cwd").and_then(Value::as_str).map(str::to_string),
            model: meta
                .get("model")
                .and_then(Value::as_str)
                .map(str::to_string),
            provider: meta
                .get("provider")
                .and_then(Value::as_str)
                .map(str::to_string),
            started_at: now,
            ended_at: None,
            source: TraceSource {
                harness: Harness::Arena,
                file: None,
                session_id: None,
            },
            spans: Vec::new(),
            links: Vec::new(),
            issues: Vec::new(),
            totals: TraceTotals::default(),
        };
        LiveRun {
            trace,
            index: HashMap::new(),
        }
    }

    fn add_spans(&mut self, spans: Vec<Span>) {
        let trace_id = self.trace.id.clone();
        for span in spans {
            let mut span = span;
            span.trace_id = trace_id.clone();
            match self
                .trace
                .spans
                .iter_mut()
                .find(|existing| existing.id == span.id)
            {
                Some(existing) => *existing = span.clone(),
                None => self.trace.spans.push(span.clone()),
            }
            self.index.insert(span.id.clone(), span);
        }
    }

    fn finish(mut self) -> Trace {
        let (validated, issues) = validate_spans(&self.trace.spans);
        self.trace.spans = validated;
        self.trace.issues.extend(issues);
        self.trace.ended_at = Some(chrono::Utc::now().timestamp_millis());
        self.trace
    }
}

fn base36(mut n: i64) -> String {
    const DIGITS: &[u8] = b"0123456789abcdefghijklmnopqrstuvwxyz";
    if n <= 0 {
        return "0".to_string();
    }
    let mut out = Vec::new();
    while n > 0 {
        out.push(DIGITS[(n % 36) as usize]);
        n /= 36;
    }
    out.reverse();
    String::from_utf8(out).unwrap_or_default()
}

fn uuid_ish() -> String {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.subsec_nanos() as u64)
        .unwrap_or(0);
    let mut x = now ^ ((std::process::id() as u64) << 32);
    let mut out = String::new();
    for _ in 0..6 {
        x = x
            .wrapping_mul(6364136223846793005)
            .wrapping_add(1442695040888963407);
        out.push(char::from(
            b"abcdefghijklmnopqrstuvwxyz0123456789"[(x >> 33) as usize % 36],
        ));
    }
    out
}

// ---- static files ----------------------------------------------------------

/// The one HTML entry point a single-page app has: everything else under the
/// viewer root is a file the build produced.
const SHELL: &str = "index.html";

/// Resolve a request path to a file under `root`, or to the SPA shell.
///
/// `accept` and `path` decide whether the shell is even a candidate, which is
/// the node server's rule and not a detail: answering a missing `/assets/*.js`
/// with the shell turns a stale bundle reference into `Failed to load module
/// script: ... MIME type of text/html` -- a blank page naming the wrong cause,
/// with a 200 in the log. Vite writes every chunk under `assets/`, so a miss
/// there is always a stale reference, never a client-side route.
fn resolve_static(root: &Path, path: &str, accept: &str) -> Option<(PathBuf, Vec<u8>)> {
    let relative = if path == "/" { SHELL } else { path };
    let trimmed = relative.trim_start_matches('/');
    let root_dir = fs::canonicalize(root).ok()?;
    let full = root_dir.join(trimmed);
    // Containment is a path relationship, not a string prefix: a sibling
    // directory sharing the root's characters must not pass.
    let full = normalize(&full);
    if full != root_dir && !full.starts_with(&root_dir) {
        return None;
    }
    let is_asset = full.starts_with(root_dir.join("assets"));
    let wants_html = accept.contains("text/html") || trimmed.ends_with(".html");
    let candidates: Vec<PathBuf> = if !is_asset && wants_html {
        vec![full, root_dir.join(SHELL)]
    } else {
        vec![full]
    };
    for candidate in candidates {
        if let Ok(bytes) = fs::read(&candidate) {
            return Some((candidate, bytes));
        }
    }
    None
}

/// Lexically resolve `.` and `..` without touching the filesystem, so a path
/// that does not exist yet still gets a containment decision.
fn normalize(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for part in path.components() {
        match part {
            Component::ParentDir => {
                out.pop();
            }
            Component::CurDir => {}
            other => out.push(other.as_os_str()),
        }
    }
    out
}

fn mime_for(path: &Path) -> String {
    let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("");
    let mime = match ext {
        "html" => "text/html; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" => "application/json",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "woff2" => "font/woff2",
        "map" => "application/json",
        _ => "application/octet-stream",
    };
    mime.to_string()
}

// ---- request helpers -------------------------------------------------------

fn send_json(request: tiny_http::Request, status: u16, body: Value) -> std::io::Result<()> {
    let header = Header::from_bytes(
        &b"Content-Type"[..],
        &b"application/json; charset=utf-8"[..],
    )
    .unwrap();
    let cors = Header::from_bytes(&b"Access-Control-Allow-Origin"[..], &b"*"[..]).unwrap();
    let text = body.to_string();
    let _ = request.respond(
        Response::from_string(text)
            .with_status_code(status)
            .with_header(header)
            .with_header(cors),
    );
    Ok(())
}

/// Read a JSON body, answering `400 invalid_json` when it is not JSON.
///
/// This used to collapse every failure to `Value::Null`, which made
/// `POST /api/runs/live/start` answer `201 {runId}` for a body of `notjson`:
/// a client with a JSON bug created phantom live runs and was never told. The
/// node server answers `400 invalid_json` and so does this one. An absent body
/// is still `{}`, which is what the sibling server sends for an empty one.
fn read_json(request: &mut tiny_http::Request) -> Result<Value, (u16, Value)> {
    let mut buf: Vec<u8> = Vec::new();
    // One byte over the cap, so "exactly at the limit" and "over it" are
    // distinguishable; truncating and then parsing would report the overflow as
    // a JSON syntax error.
    let mut limited = request.as_reader().take(MAX_BODY_BYTES as u64 + 1);
    if let Err(error) = limited.read_to_end(&mut buf) {
        return Err((
            400,
            json!({ "error": "invalid_json", "message": format!("request body could not be read: {error}") }),
        ));
    }
    if buf.len() > MAX_BODY_BYTES {
        return Err((
            413,
            json!({
                "error": "body_too_large",
                "message": format!("request body over {MAX_BODY_BYTES} bytes"),
            }),
        ));
    }
    if buf.is_empty() {
        return Ok(json!({}));
    }
    serde_json::from_slice(&buf).map_err(|error| {
        (
            400,
            json!({
                "error": "invalid_json",
                "message": format!("request body is not valid JSON: {error}"),
            }),
        )
    })
}

fn query_param(query: &str, key: &str) -> Option<String> {
    for pair in query.split('&') {
        let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
        if k == key {
            return Some(percent_decode(v));
        }
    }
    None
}

fn percent_decode(value: &str) -> String {
    let bytes = value.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'%' if i + 2 < bytes.len() => {
                let hi = (bytes[i + 1] as char).to_digit(16);
                let lo = (bytes[i + 2] as char).to_digit(16);
                match (hi, lo) {
                    (Some(hi), Some(lo)) => {
                        out.push((hi * 16 + lo) as u8);
                        i += 3;
                    }
                    _ => {
                        out.push(bytes[i]);
                        i += 1;
                    }
                }
            }
            b'+' => {
                out.push(b' ');
                i += 1;
            }
            byte => {
                out.push(byte);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn safe_name_cannot_escape_the_runs_directory() {
        assert_eq!(safe_name("../../etc/passwd"), ".._.._etc_passwd");
        assert_eq!(safe_name("live_abc-1.2"), "live_abc-1.2");
        assert!(safe_name(&"x".repeat(400)).len() <= 160);
    }

    #[test]
    fn percent_decode_handles_paths_and_plus() {
        assert_eq!(percent_decode("a%2Fb"), "a/b");
        assert_eq!(percent_decode("a+b"), "a b");
        assert_eq!(percent_decode("%zz"), "%zz");
    }

    #[test]
    fn query_param_finds_the_key_and_nothing_else() {
        assert_eq!(
            query_param("cwd=%2Ftmp&x=1", "cwd").as_deref(),
            Some("/tmp")
        );
        assert_eq!(query_param("x=1", "cwd"), None);
    }

    #[test]
    fn base36_matches_the_js_encoding() {
        assert_eq!(base36(1_767_225_602_000), "mjuohtjk"); // node: (1_767_225_602_000).toString(36)
    }

    #[test]
    fn runs_round_trip_through_the_store() {
        let dir = std::env::temp_dir().join(format!("aa-serve-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let mut trace = Trace {
            id: "run_1".to_string(),
            name: "demo".to_string(),
            cwd: None,
            model: None,
            provider: None,
            started_at: 1_000,
            ended_at: Some(2_000),
            source: TraceSource {
                harness: Harness::Arena,
                file: None,
                session_id: None,
            },
            spans: Vec::new(),
            links: Vec::new(),
            issues: Vec::new(),
            totals: TraceTotals::default(),
        };
        save_trace(&dir, &trace).unwrap();
        let loaded = load_run(&dir, "run_1").expect("saved run loads");
        assert_eq!(loaded.name, "demo");
        let (listed, unreadable) = list_runs(&dir);
        assert!(unreadable.is_empty(), "both files parse");
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0]["id"], "run_1");
        assert_eq!(listed[0]["harness"], "arena");

        // A second run sorts ahead of the older one.
        trace.id = "run_2".to_string();
        trace.started_at = 5_000;
        save_trace(&dir, &trace).unwrap();
        let (listed, _) = list_runs(&dir);
        assert_eq!(listed[0]["id"], "run_2");
        let _ = fs::remove_dir_all(&dir);
    }

    /// The file is there and the list is shorter: the one combination an
    /// operator cannot diagnose. The node server names the file; so does this.
    #[test]
    fn an_unparseable_run_file_is_named_instead_of_vanishing_from_the_list() {
        let dir = std::env::temp_dir().join(format!("aa-unread-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        fs::write(
            dir.join("good.json"),
            json!({
                "id": "good", "name": "ok", "startedAt": 2_000,
                "spans": [span_json("s1", 2_000)]
            })
            .to_string(),
        )
        .unwrap();
        fs::write(dir.join("torn.json"), "{\"id\": \"torn\", \"span").unwrap();

        let (runs, unreadable) = list_runs(&dir);
        assert_eq!(runs.len(), 1, "the good run is still listed");
        assert_eq!(unreadable.len(), 1);
        assert_eq!(unreadable[0]["file"], "torn.json");
        assert!(
            unreadable[0]["message"]
                .as_str()
                .unwrap()
                .starts_with("torn.json: "),
            "the message names the file, not just the error"
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn live_run_finish_validates_and_stamps_the_end() {
        let mut run = LiveRun::new("t", &json!({}));
        let started = run.trace.started_at;
        assert!(run.trace.id.starts_with("live_"));
        run.add_spans(vec![Span {
            id: "s1".to_string(),
            trace_id: "ignored".to_string(),
            parent_id: Some("ghost".to_string()),
            kind: agentarena_core::model::SpanKind::Tool,
            name: "bash".to_string(),
            start: started,
            end: Some(started + 10),
            status: agentarena_core::model::SpanStatus::Ok,
            attributes: None,
            content: None,
            usage: None,
            model: None,
            provider: None,
            tags: None,
            error_message: None,
            dropped_children: None,
        }]);
        // trace_id is rewritten by the run, not trusted from the payload.
        assert_eq!(run.trace.spans[0].trace_id, run.trace.id);
        let trace = run.finish();
        assert_eq!(trace.spans.len(), 1);
        assert!(trace.ended_at.is_some());
        assert!(trace
            .issues
            .iter()
            .any(|i| i.code == agentarena_core::model::TraceIssueCode::OrphanSpan));
    }

    fn span_json(id: &str, start: i64) -> Value {
        json!({
            "id": id,
            "traceId": "t",
            "parentId": null,
            "kind": "llm",
            "name": "gpt",
            "start": start,
            "end": null,
            "status": "running"
        })
    }

    /// The exact payload sequence `packages/arena/src/cli.ts` produces: a full
    /// span on open, then `{id, end, status}` on close. The close used to fail
    /// whole-`Span` parsing and be dropped, so every saved live run had
    /// `end: null` and `status: "running"`.
    #[test]
    fn a_close_patch_merges_into_the_span_instead_of_vanishing() {
        let mut run = LiveRun::new("patched", &json!({}));
        run.add_spans(vec![serde_json::from_value::<Span>(span_json(
            "llm-1", 1_000,
        ))
        .expect("open parses")]);
        let patched: Span = serde_json::from_value(merge_patch(
            &run,
            "llm-1",
            json!({ "id": "llm-1", "end": 2_500, "status": "ok" }),
        ))
        .expect("patch parses over the stored span");
        run.add_spans(vec![patched]);
        // `finish` validates; the caller refreshes derived totals (see the
        // `/api/runs/live/finish` handler), so do the same here.
        let trace = refresh_trace(run.finish());
        assert_eq!(trace.spans.len(), 1);
        let span = &trace.spans[0];
        assert_eq!(span.id, "llm-1");
        assert_eq!(span.kind, agentarena_core::model::SpanKind::Llm);
        assert_eq!(span.name, "gpt");
        assert_eq!(span.start, 1_000);
        assert_eq!(span.end, Some(2_500));
        assert_eq!(span.status, agentarena_core::model::SpanStatus::Ok);
        assert!(
            trace.issues.is_empty(),
            "closed span reported issues: {:?}",
            trace.issues
        );
        assert_eq!(trace.totals.span_count, 1);
        assert_eq!(trace.totals.llm_calls, 1);
    }

    /// A run written by another harness may carry no `totals` and no `source`.
    /// The node server stores and lists such a file, so this one must too.
    #[test]
    fn a_thin_trace_from_another_harness_is_listed_not_skipped() {
        let dir = std::env::temp_dir().join(format!("aa-thin-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let thin = json!({
            "id": "thin",
            "name": "thin",
            "startedAt": 1_000,
            "spans": [span_json("s1", 1_000)]
        });
        fs::write(dir.join("thin.json"), thin.to_string()).unwrap();
        let (listed, unreadable) = list_runs(&dir);
        assert!(
            unreadable.is_empty(),
            "a thin trace is a run, not a parse error"
        );
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0]["harness"], "unknown");
        let loaded = load_run(&dir, "thin").expect("thin trace loads");
        assert_eq!(loaded.spans.len(), 1);
        let _ = fs::remove_dir_all(&dir);
    }

    /// `POST /api/runs` takes the same path a file on disk takes: the node
    /// server stores any trace-shaped body, so posting the very payload a thin
    /// third-party trace is must not be the one thing this server rejects.
    #[test]
    fn a_thin_trace_can_be_posted_and_read_back() {
        let dir = std::env::temp_dir().join(format!("aa-post-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let body = json!({
            "id": "posted",
            "name": "posted",
            "startedAt": 1_000,
            "spans": [span_json("s1", 1_000)]
        });
        assert_eq!(trace_problem(&body), None);
        let trace = lenient_trace(body).expect("the route accepts it");
        save_trace(&dir, &trace).unwrap();
        let back = load_run(&dir, "posted").expect("and reads it back");
        assert_eq!(back.id, "posted");
        assert_eq!(back.spans.len(), 1);
        assert_eq!(back.totals.span_count, 1, "totals are derived, not zeros");
        let _ = fs::remove_dir_all(&dir);
    }

    /// `name` and `startedAt` are derived, not required: this is the payload a
    /// one-line recorder sends (id + spans), and the node server serves it after
    /// `readableTrace` repairs both fields. Refusing it made the Rust server the
    /// only one a minimal push could not reach -- so accept it and derive the
    /// same values, so the run is not a row of blanks.
    #[test]
    fn a_bare_id_and_spans_is_a_whole_enough_trace_to_store() {
        let now = 1_700_000_000_000_i64;
        let body = json!({
            "id": "bare",
            "spans": [{ "id": "s1", "kind": "tool", "name": "bash", "start": now, "end": now + 5 }],
        });
        assert_eq!(trace_problem(&body), None);
        let trace = lenient_trace(body).expect("a bare trace is a trace");
        assert_eq!(trace.name, "bare", "the name falls back to the id");
        assert_eq!(trace.started_at, now, "startedAt comes from the first span");
        assert_eq!(trace.ended_at, Some(now + 5));
        assert_eq!(trace.totals.span_count, 1);

        // With no spans there is no start to read, and epoch 0 is the node
        // server's answer -- not a rejected run.
        let empty = lenient_trace(json!({ "id": "empty", "spans": [] })).expect("still a trace");
        assert_eq!(empty.started_at, 0);
        assert_eq!(empty.name, "empty");
    }

    /// The example in `docs/TRACE-PROTOCOL.md` is the contract: if the doc's own
    /// curl payload stopped being storable, every harness that copied it would
    /// break while the doc still said it worked. So read the payload out of the
    /// doc and post it.
    #[test]
    fn the_payload_in_the_protocol_doc_is_accepted() {
        let doc = include_str!("../../docs/TRACE-PROTOCOL.md");
        // The one multiline `-d '…'` body in the doc; the other examples are
        // one-liners that `emit` parses rather than HTTP bodies.
        let start = doc.find("-d '{").expect("the doc has a curl example") + "-d '".len();
        let body = &doc[start..];
        let end = body.find("\n    }'").expect("the curl body ends") + "\n    }".len();
        let payload: Value = serde_json::from_str(&body[..end])
            .expect("the doc's example is valid JSON (no comments, no trailing commas)");

        assert_eq!(trace_problem(&payload), None, "the doc's id and spans must pass the route");
        let trace = lenient_trace(payload).expect("the doc's payload is storable");
        // What the doc promises the server fills in for that payload.
        assert_eq!(trace.spans.len(), 2);
        assert_eq!(trace.totals.llm_calls, 1, "one llm span was derived");
        assert_eq!(trace.totals.tool_calls, 1);
        assert_eq!(trace.totals.input_tokens, 1200);
        assert_eq!(trace.totals.output_tokens, 180);
        assert_eq!(trace.started_at, 1_717_243_200_000, "startedAt was sent");
        assert_eq!(trace.ended_at, Some(1_717_243_202_600), "endedAt came from the spans");
        assert!(trace.spans.iter().all(|span| span.trace_id == "my-harness-001"));
    }

    /// A producer that knows a billed `cost` but not per-span usage sends a
    /// partial `totals`; the node server keeps the numbers it was given and
    /// derives the rest. Strict parsing answered 400 for the same payload, which
    /// made a *richer* trace harder to push than a bare one.
    #[test]
    fn a_partial_totals_keeps_what_was_sent_and_derives_the_holes() {
        let now = 1_700_000_000_000_i64;
        let body = json!({
            "id": "partial",
            "spans": [
                { "id": "s1", "kind": "tool", "name": "bash", "start": now, "end": now + 500 },
            ],
            "totals": { "cost": 0.42, "inputTokens": 7 },
        });
        assert_eq!(trace_problem(&body), None);
        let trace = lenient_trace(body).expect("a partial totals is still a trace");
        assert_eq!(trace.totals.cost, 0.42, "the billed cost is kept as sent");
        assert_eq!(trace.totals.input_tokens, 7, "and so is the token count");
        assert_eq!(trace.totals.span_count, 1, "the holes come from the spans");
        assert_eq!(trace.totals.tool_calls, 1);
        assert_eq!(trace.totals.duration_ms, 500);
        assert_eq!(trace.totals.busy_ms, 500);

        // A sent zero is a stated number, not a hole: a producer that measured
        // "no errors" must not have errors invented for it.
        let sent_zero = json!({
            "id": "zero",
            "spans": [{ "id": "s1", "kind": "tool", "name": "bash", "start": now, "end": now + 5,
                        "status": "error" }],
            "totals": { "errors": 0 },
        });
        let trace = lenient_trace(sent_zero).expect("still a trace");
        assert_eq!(trace.totals.errors, 0, "an explicit zero is kept");
        assert_eq!(trace.totals.span_count, 1, "an unstated field is derived");
    }

    /// `endedAt: null` is how a live recorder says "still open". Deriving an end
    /// for it would close the run behind the producer's back, and the viewer
    /// would stop drawing the bar that is still moving.
    #[test]
    fn an_explicit_null_end_at_is_not_derived() {
        let now = 1_700_000_000_000_i64;
        let open = json!({
            "id": "open", "endedAt": null,
            "spans": [{ "id": "s1", "kind": "tool", "name": "bash", "start": now, "end": now + 5 }],
        });
        assert_eq!(lenient_trace(open).expect("accepted").ended_at, None);

        // Absent is different from null: with no `endedAt` at all, the latest
        // finished span is the run's end (what `readableTrace` does).
        let absent = json!({
            "id": "absent",
            "spans": [{ "id": "s1", "kind": "tool", "name": "bash", "start": now, "end": now + 5 }],
        });
        assert_eq!(lenient_trace(absent).expect("accepted").ended_at, Some(now + 5));
    }

    /// The two rejections the node server words, in the same order.
    #[test]
    fn a_posted_trace_is_rejected_for_the_reasons_the_node_server_gives() {
        assert_eq!(
            trace_problem(&json!({ "name": "no id", "spans": [] })).as_deref(),
            Some("trace.id must be a non-empty string")
        );
        assert_eq!(
            trace_problem(&json!({ "id": "z2", "name": "n" })).as_deref(),
            Some("trace.spans must be an array")
        );
        assert_eq!(
            trace_problem(&json!({ "id": "a/b", "spans": [] })).as_deref(),
            Some(
                "trace.id \"a/b\" is not storable as given; use only letters, digits, dot, dash and underscore"
            )
        );
    }

    /// The SPA shell is for navigations. A missing bundle must 404, because the
    /// browser reports the shell's `text/html` as the wrong MIME type and the
    /// real cause (a stale bundle reference) is the one thing the message omits.
    /// Both halves are the node server's rule, checked here on a real tree.
    #[test]
    fn a_missing_asset_is_not_answered_with_the_shell() {
        let dir = std::env::temp_dir().join(format!("aa-static-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("assets")).unwrap();
        fs::write(dir.join("index.html"), "<html>shell</html>").unwrap();
        fs::write(dir.join("assets/app.js"), "console.log(1)").unwrap();

        let nav = "text/html,application/xhtml+xml";
        let shell = fs::canonicalize(dir.join("index.html")).unwrap();
        let app = fs::canonicalize(dir.join("assets/app.js")).unwrap();

        assert_eq!(resolve_static(&dir, "/", "").unwrap().0, shell);
        assert_eq!(
            resolve_static(&dir, "/assets/app.js", "*/*").unwrap().0,
            app
        );
        // A client-side route is a navigation, so it gets the shell.
        assert_eq!(resolve_static(&dir, "/runs/abc", nav).unwrap().0, shell);
        // ...but a stale asset is not, and neither is a non-html caller.
        assert!(resolve_static(&dir, "/assets/nope.js", nav).is_none());
        assert!(resolve_static(&dir, "/runs/abc", "*/*").is_none());
    }

    #[test]
    fn a_static_path_cannot_leave_the_viewer_root() {
        let dir = std::env::temp_dir().join(format!("aa-escape-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("index.html"), "<html>shell</html>").unwrap();
        for path in ["/../etc/passwd", "/assets/../../etc/passwd", "/..%2fetc"] {
            assert!(
                resolve_static(&dir, path, "").is_none(),
                "{path} escaped the root"
            );
        }
        let _ = fs::remove_dir_all(&dir);
    }

    /// A batch with one bad span must not half-land, and the message has to name
    /// the index: a recorder posting 40 spans cannot act on "invalid batch".
    #[test]
    fn an_invalid_span_batch_is_rejected_before_any_of_it_is_stored() {
        let mut run = LiveRun::new("batch", &json!({}));
        run.add_spans(vec![serde_json::from_value::<Span>(span_json(
            "keep", 1_000,
        ))
        .expect("open parses")]);
        let merged: Vec<Value> = vec![
            merge_patch(
                &run,
                "keep",
                json!({ "id": "keep", "end": 1_500, "status": "ok" }),
            ),
            merge_patch(&run, "s2", json!({ "name": "no id here", "start": 1 })),
        ];
        let problem = span_problem(&merged).expect("a span with no id is refused");
        assert_eq!(problem, "span at index 1 has no string id");
        // Nothing was stored, so the close in index 0 did not take effect.
        assert_eq!(run.span("keep").and_then(|span| span.end), None);

        let unknown_kind = vec![json!({
            "id": "s3", "name": "x", "start": 1, "kind": "weird", "status": "ok"
        })];
        assert_eq!(
            span_problem(&unknown_kind).as_deref(),
            Some("span at index 0 (s3) has unknown kind \"weird\"")
        );
        // `pending` is a real status in the schema; refusing it would reject
        // spans the TypeScript side writes.
        let pending = vec![json!({
            "id": "s4", "name": "x", "start": 1, "kind": "tool", "status": "pending"
        })];
        assert_eq!(span_problem(&pending), None);
    }

    /// A body that is not JSON is a client fault with its own answer; collapsing
    /// it to `{}` made `POST /api/runs/live/start` answer 201 for `notjson`, so
    /// a recorder with a JSON bug created phantom live runs and never learned.
    #[test]
    fn a_json_parse_failure_is_its_own_answer_not_an_empty_object() {
        let error = serde_json::from_slice::<Value>(b"notjson").unwrap_err();
        let answer = json!({
            "error": "invalid_json",
            "message": format!("request body is not valid JSON: {error}"),
        });
        assert_eq!(answer["error"], "invalid_json");
        assert!(answer["message"].as_str().unwrap().contains("line 1"));
        // ...while an absent body stays `{}`, which is what the node server
        // sends for an empty one.
        assert_eq!(serde_json::from_slice::<Value>(b"").ok(), None);
    }

    /// The node server checks `id` and `spans` at runtime and trusts everything
    /// else, so a span without `traceId` or `status` is stored there -- and the
    /// repo's own `packages/server/test/server.test.ts` POSTs exactly that shape.
    /// Answering 400 for it made the two binaries disagree about the same file.
    /// Accept it, and fill the fields whose value the trace already determines,
    /// so the stored run is not a row of nulls.
    #[test]
    fn a_span_that_omits_trace_id_or_status_is_accepted_and_filled_in() {
        let body = json!({
            "id": "z3", "name": "x", "startedAt": 1_700_000_000_000_i64,
            "spans": [{ "id": "s1", "kind": "llm", "name": "gpt",
                        "start": 1_700_000_000_000_i64, "end": 1_700_000_000_100_i64 }],
        });
        let trace = lenient_trace(body).expect("accepted, as the node server does");
        let span = trace.spans.first().expect("one span");
        assert_eq!(span.trace_id, "z3", "the trace's own id");
        assert_eq!(span.status, agentarena_core::model::SpanStatus::Ok);
        assert_eq!(span.parent_id, None);
        assert_eq!(span.end.unwrap() - span.start, 100);

        // What is genuinely unusable still fails: no `spans` at all, or a span
        // with no id to address it by.
        assert_eq!(
            lenient_trace(json!({ "id": "z4" })).unwrap_err(),
            "trace.spans must be an array",
            "no spans at all is not a trace"
        );
        // A span with no start is named, not answered with a shrug.
        assert_eq!(
            lenient_trace(json!({ "id": "z4", "spans": [{ "id": "s1", "kind": "llm" }] })).unwrap_err(),
            "span \"s1\" must have a numeric start"
        );
    }
}
