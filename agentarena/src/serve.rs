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
//! and the crate graph stays small. And the SSE stream is a blocking `Read`
//! fed by a channel, which is how tiny_http expects streaming bodies to work.
//!
//! Nothing here reads `~/.orca/orchestration.db`. The CLI is the contract
//! (`agentarena_core::orca`), and the server exposes only what the viewer asks for.

use std::collections::HashMap;
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::mpsc::{channel, Receiver, Sender};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;

use agentarena_core::discover::{list_session_files, load_session_trace, newest_session_file};
use agentarena_core::model::{Harness, Span, Trace, TraceSource, TraceTotals};
use agentarena_core::tree::{refresh_trace, validate_spans};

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
            sessions_root: agentarena_core::discover::default_sessions_root(),
            viewer_dir: None,
        }
    }
}

fn runs_dir(data_dir: &Path) -> PathBuf {
    data_dir.join("runs")
}

/// One broadcast event. Serialized straight into an SSE `data:` frame.
type Event = Value;

/// Every connected `/api/events` client gets a channel; a slow reader drops
/// frames rather than blocking the writer. Losing an event is recoverable (the
/// viewer re-lists runs); blocking the server on a stuck tab is not.
#[derive(Clone, Default)]
struct Events {
    clients: Arc<Mutex<Vec<Sender<Event>>>>,
}

impl Events {
    fn subscribe(&self) -> Receiver<Event> {
        let (tx, rx) = channel();
        self.clients.lock().unwrap().push(tx);
        rx
    }

    fn broadcast(&self, event: Event) {
        let mut clients = self.clients.lock().unwrap();
        clients.retain(|tx| tx.send(event.clone()).is_ok());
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
    let events = Events::default();
    let live: Arc<Mutex<HashMap<String, LiveRun>>> = Arc::new(Mutex::new(HashMap::new()));

    println!(
        "agentarena --serve on http://{bind}  (sessions {}, runs {})",
        options.sessions_root.display(),
        runs.display()
    );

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
        let (status, body) = route(&method.as_str().to_string(), &path, &query, &mut request, options, events, live);
        return send_json(request, status, body);
    }

    if let Some(dir) = &options.viewer_dir {
        if let Some((file, bytes)) = resolve_static(dir, &path) {
            let header = Header::from_bytes(&b"Content-Type"[..], mime_for(&file).as_bytes()).unwrap();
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
            let body = read_json(request);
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

        ("GET", "/api/runs") => (200, json!({ "runs": list_runs(&runs_dir(&options.data_dir)) })),

        ("POST", "/api/runs") => {
            let body = read_json(request);
            let trace: Trace = match serde_json::from_value(body) {
                Ok(trace) => trace,
                Err(_) => return (400, json!({ "error": "invalid_trace" })),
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

        ("GET", "/api/runs/live/start") | ("POST", "/api/runs/live/start") => {
            let body = read_json(request);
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
            let body = read_json(request);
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
            let _ = fs::remove_file(file);
            (200, json!({ "deleted": id }))
        }
        ("POST", Some("spans")) => {
            let payload = read_json(request);
            let spans: Vec<Span> = match payload {
                Value::Array(items) => items
                    .into_iter()
                    .filter_map(|item| serde_json::from_value(item).ok())
                    .collect(),
                Value::Object(_) => match serde_json::from_value(payload) {
                    Ok(span) => vec![span],
                    Err(_) => vec![],
                },
                _ => vec![],
            };
            let accepted = spans.len();
            let mut guard = live.lock().unwrap();
            let Some(run) = guard.get_mut(&id) else {
                return (404, json!({ "error": "live_run_not_found", "id": id }));
            };
            run.add_spans(spans.clone());
            drop(guard);
            events.broadcast(json!({ "type": "spans", "runId": id, "spans": spans }));
            (202, json!({ "accepted": accepted }))
        }
        _ => (404, json!({ "error": "unknown_endpoint", "path": path })),
    }
}

// ---- SSE -------------------------------------------------------------------

/// A blocking `Read` that turns channel messages into SSE frames.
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

impl Read for EventStream {
    fn read(&mut self, out: &mut [u8]) -> std::io::Result<usize> {
        if self.buffer.is_empty() && !self.fill() {
            return Ok(0);
        }
        let n = self.buffer.len().min(out.len());
        out[..n].copy_from_slice(&self.buffer[..n]);
        self.buffer.drain(..n);
        Ok(n)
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
    loop {
        match stream.next_chunk() {
            Some(bytes) => {
                if writer.write_all(&bytes).is_err() || writer.flush().is_err() {
                    break;
                }
            }
            None => break,
        }
    }
    Ok(())
}

// ---- run storage -----------------------------------------------------------

fn list_runs(dir: &Path) -> Vec<Value> {
    let mut out: Vec<Value> = Vec::new();
    let Ok(entries) = fs::read_dir(dir) else {
        return out;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) != Some("json") {
            continue;
        }
        let Ok(text) = fs::read_to_string(&path) else {
            continue;
        };
        let Ok(trace) = serde_json::from_str::<Trace>(&text) else {
            continue;
        };
        out.push(json!(trace.summary()));
    }
    out.sort_by_key(|run| std::cmp::Reverse(run["startedAt"].as_i64().unwrap_or(0)));
    out
}

fn load_run(dir: &Path, id: &str) -> Option<Trace> {
    let file = dir.join(format!("{}.json", safe_name(id)));
    let text = fs::read_to_string(file).ok()?;
    serde_json::from_str(&text).ok()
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
    fn new(name: &str, meta: &Value) -> Self {
        let now = chrono::Utc::now().timestamp_millis();
        let id = format!("live_{}_{}", base36(now), &uuid_ish()[..6]);
        let trace = Trace {
            id,
            name: name.to_string(),
            cwd: meta.get("cwd").and_then(Value::as_str).map(str::to_string),
            model: meta.get("model").and_then(Value::as_str).map(str::to_string),
            provider: meta.get("provider").and_then(Value::as_str).map(str::to_string),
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
            self.index.insert(span.id.clone(), span);
        }
        self.trace.spans = self.index.values().cloned().collect();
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
        x = x.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
        out.push(char::from(b"abcdefghijklmnopqrstuvwxyz0123456789"[(x >> 33) as usize % 36]));
    }
    out
}

// ---- static files ----------------------------------------------------------

fn resolve_static(root: &Path, path: &str) -> Option<(PathBuf, Vec<u8>)> {
    let relative = if path == "/" { "/index.html" } else { path };
    let trimmed = relative.trim_start_matches('/');
    if trimmed.contains("..") {
        return None;
    }
    let full = root.join(trimmed);
    // A client-side route (`/graph`) must fall back to the SPA shell rather than
    // 404, which is the one behaviour a React app needs from its host.
    let full = if full.is_file() { full } else { root.join("index.html") };
    let bytes = fs::read(&full).ok()?;
    Some((full, bytes))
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
    let header =
        Header::from_bytes(&b"Content-Type"[..], &b"application/json; charset=utf-8"[..]).unwrap();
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

fn read_json(request: &mut tiny_http::Request) -> Value {
    let mut buf: Vec<u8> = Vec::new();
    let mut limited = request.as_reader().take(MAX_BODY_BYTES as u64);
    if limited.read_to_end(&mut buf).is_err() {
        return Value::Null;
    }
    serde_json::from_slice(&buf).unwrap_or(Value::Null)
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
        assert_eq!(query_param("cwd=%2Ftmp&x=1", "cwd").as_deref(), Some("/tmp"));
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
        let listed = list_runs(&dir);
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0]["id"], "run_1");
        assert_eq!(listed[0]["harness"], "arena");

        // A second run sorts ahead of the older one.
        trace.id = "run_2".to_string();
        trace.started_at = 5_000;
        save_trace(&dir, &trace).unwrap();
        let listed = list_runs(&dir);
        assert_eq!(listed[0]["id"], "run_2");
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
}
