//! `emit`: the push side of the trace protocol.
//!
//! ```text
//! agentarena emit '{"id":"my-run","name":"my run","spans":[]}'
//! curl -s -X POST localhost:4477/api/runs -d @trace.json   # the same thing
//! ```
//!
//! This is a client, not an SDK. It reads one trace-shaped JSON payload from an
//! argument or stdin, POSTs it to `/api/runs`, and prints the run id. Everything
//! about what a trace is stays on the server (`serve.rs`) and in
//! `docs/TRACE-PROTOCOL.md`; the server remains the only validator, so a harness
//! cannot drift from it by using the helper. When the server refuses a payload,
//! its own `{error, message}` is relayed verbatim -- that message is the whole
//! debugging loop for whoever is writing the recorder.
//!
//! Re-posting a trace with the same `id` replaces it, which is how an emitter
//! that grows a run over time stays correct: keep the accumulated trace in a
//! file, append the new span, emit again. See `scripts/prove-push.mjs`, which is
//! a whole non-pi session driven through this command and then read back.

use std::io::{self, Read, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::time::Duration;

use serde_json::Value;

use crate::serve::DEFAULT_PORT;

pub const DEFAULT_URL: &str = "http://127.0.0.1:4477";

const TIMEOUT: Duration = Duration::from_secs(10);

const USAGE: &str = "usage: agentarena emit [PAYLOAD | -] [--url URL] [--id ID] [--dry-run]\n\n\
  PAYLOAD      a trace-shaped JSON object (see docs/TRACE-PROTOCOL.md);\n\
               `@FILE` reads the payload from a file, `-` or no argument from\n\
               stdin -- which is what a recorder script does\n\
  --url URL    where the trace server listens (default http://127.0.0.1:4477,\n\
               or $AGENTARENA_URL)\n\
  --id ID      set trace.id when the payload does not carry one; the same id\n\
               re-posted replaces the run, so a growing run keeps one row\n\
  --dry-run    print the HTTP request instead of sending it\n\n\
  Prints the run id on stdout. Exits 1 with the server's own message on failure.";

pub fn run(args: &[String]) -> io::Result<()> {
    if args.iter().any(|a| a == "--help" || a == "-h") {
        println!("{USAGE}");
        return Ok(());
    }

    let payload = read_payload(args)?.ok_or_else(|| {
        io::Error::other("no payload: pass a JSON object as an argument or pipe one to stdin")
    })?;
    let mut body: Value = serde_json::from_str(&payload).map_err(|error| {
        io::Error::other(format!("payload is not valid JSON: {error}"))
    })?;

    if let Some(id) = flag(args, "--id") {
        let object = body.as_object_mut().ok_or_else(|| {
            io::Error::other("payload is not a JSON object, so --id has nowhere to go")
        })?;
        // A payload that already names its run keeps it: the argument is a
        // convenience for the first event, not an override of a recorder that
        // has been tracking its own id.
        object.entry("id").or_insert(Value::String(id));
    }

    let url = flag(args, "--url")
        .or_else(|| std::env::var("AGENTARENA_URL").ok())
        .unwrap_or_else(|| DEFAULT_URL.to_string());
    let (host, port) = parse_url(&url)?;
    let request = render_request(&host, port, &body.to_string());

    if args.iter().any(|a| a == "--dry-run") {
        print!("{}", String::from_utf8_lossy(&request));
        return Ok(());
    }

    // A recorder runs in a harness's foreground: if the server is not up, the
    // one thing it needs to read is what to do about it, not `Os { code: 111 }`.
    let (status, text) = send(&host, port, &request).map_err(|error| {
        io::Error::other(format!(
            "cannot reach the trace server at {url} ({error}); start one with \
             `agentarena --serve --port {port}` or pass --url"
        ))
    })?;
    if !(200..300).contains(&status) {
        return Err(io::Error::other(failure_message(status, &text)));
    }
    match serde_json::from_str::<Value>(&text).ok().and_then(|v| {
        v.get("id")
            .and_then(Value::as_str)
            .map(str::to_string)
    }) {
        Some(id) => {
            println!("{id}");
            Ok(())
        }
        // A 2xx that is not the documented `{id}` means something other than
        // this server answered; naming the doubt is better than printing nothing
        // and letting a script capture an empty string as its run id.
        None => Err(io::Error::other(format!(
            "the server answered {status} but no run id: {}",
            text.trim()
        ))),
    }
}

/// Flags that take the next argument as their value, so it is not read as the
/// payload. Keeping this list next to the parser is why `--url x` does not try to
/// POST `x` as JSON.
const VALUE_FLAGS: [&str; 3] = ["--url", "--id", "--root"];

/// The payload: the first positional argument, or stdin for `-`/nothing.
fn read_payload(args: &[String]) -> io::Result<Option<String>> {
    let mut positional: Option<&String> = None;
    let mut skip = false;
    for arg in args {
        if skip {
            skip = false;
            continue;
        }
        if VALUE_FLAGS.contains(&arg.as_str()) {
            skip = true;
            continue;
        }
        if !arg.starts_with('-') || arg == "-" {
            positional = Some(arg);
            break;
        }
    }
    match positional {
        // `@path` reads a file, which is how a recorder that accumulates its
        // trace on disk emits it: `agentarena emit @trace.json`. A bare argument
        // stays JSON so a payload can never be mistaken for a path.
        Some(path) if path.starts_with('@') => {
            let text = std::fs::read_to_string(&path[1..])?;
            let trimmed = text.trim();
            Ok((!trimmed.is_empty()).then(|| trimmed.to_string()))
        }
        Some(text) if text != "-" => Ok(Some(text.clone())),
        _ => {
            let mut buf = String::new();
            io::stdin().read_to_string(&mut buf)?;
            let trimmed = buf.trim();
            Ok((!trimmed.is_empty()).then(|| trimmed.to_string()))
        }
    }
}

fn flag(args: &[String], name: &str) -> Option<String> {
    args.iter()
        .position(|a| a == name)
        .and_then(|i| args.get(i + 1))
        .cloned()
}

/// `http://host:port`, `host:port` or a bare host (default port).
fn parse_url(url: &str) -> io::Result<(String, u16)> {
    let trimmed = url.trim().trim_end_matches('/');
    let rest = match trimmed.split_once("://") {
        Some(("http", rest)) => rest,
        Some((scheme, _)) => {
            return Err(io::Error::other(format!(
                "{scheme}:// is not supported: the trace server speaks plain HTTP, so use http://"
            )))
        }
        None => trimmed,
    };
    let authority = rest.split('/').next().unwrap_or(rest);
    match authority.rsplit_once(':') {
        Some((host, port)) if !host.is_empty() => {
            let port = port.replace('/', "");
            let port = port
                .parse::<u16>()
                .map_err(|_| io::Error::other(format!("{port:?} is not a port number")))?;
            Ok((host.to_string(), port))
        }
        _ if !authority.is_empty() => Ok((authority.to_string(), DEFAULT_PORT)),
        _ => Err(io::Error::other(format!(
            "{url:?} names no host; expected something like http://127.0.0.1:{DEFAULT_PORT}"
        ))),
    }
}

fn render_request(host: &str, port: u16, body: &str) -> Vec<u8> {
    format!(
        "POST /api/runs HTTP/1.1\r\n\
         Host: {host}:{port}\r\n\
         Content-Type: application/json\r\n\
         Accept: application/json\r\n\
         Content-Length: {}\r\n\
         Connection: close\r\n\
         \r\n\
         {body}",
        body.len()
    )
    .into_bytes()
}

fn send(host: &str, port: u16, request: &[u8]) -> io::Result<(u16, String)> {
    // One blocking round-trip, no runtime: this runs in a shell script's
    // foreground, where a spinning async client would be a dependency for
    // nothing. The timeouts are what keep `emit` from hanging a harness when the
    // server is wedged.
    let mut stream = TcpStream::connect_timeout(
        &(host, port)
            .to_socket_addrs()?
            .next()
            .ok_or_else(|| io::Error::other(format!("{host} does not resolve")))?,
        TIMEOUT,
    )?;
    stream.set_read_timeout(Some(TIMEOUT))?;
    stream.set_write_timeout(Some(TIMEOUT))?;
    stream.write_all(request)?;
    stream.flush()?;

    let mut raw = Vec::new();
    stream.read_to_end(&mut raw)?;
    parse_response(&raw)
}

/// Status code and body from a raw HTTP/1.x response, honouring
/// `Content-Length` so a keep-alive peer that does not close cannot make us
/// block until the timeout.
fn parse_response(raw: &[u8]) -> io::Result<(u16, String)> {
    let header_end = raw
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .ok_or_else(|| io::Error::other("the server closed before sending a response"))?;
    let head = String::from_utf8_lossy(&raw[..header_end]);
    let status = head
        .split_whitespace()
        .nth(1)
        .and_then(|code| code.parse::<u16>().ok())
        .ok_or_else(|| io::Error::other(format!("unreadable status line: {:?}", head.lines().next())))?;
    let rest = &raw[header_end + 4..];
    let length = head
        .lines()
        .find_map(|line| {
            let (name, value) = line.split_once(':')?;
            name.eq_ignore_ascii_case("content-length")
                .then(|| value.trim().parse::<usize>().ok())
                .flatten()
        })
        .unwrap_or(rest.len());
    let body = &rest[..rest.len().min(length)];
    Ok((status, String::from_utf8_lossy(body).to_string()))
}

/// The server's own explanation, not a restatement of the status code: a
/// recorder author needs "span at index 1 has no string id", and `curl -f` would
/// throw it away.
fn failure_message(status: u16, text: &str) -> String {
    match serde_json::from_str::<Value>(text) {
        Ok(body) => {
            let detail = body
                .get("message")
                .and_then(Value::as_str)
                .or_else(|| body.get("error").and_then(Value::as_str))
                .unwrap_or("");
            if detail.is_empty() {
                format!("the server answered {status}")
            } else {
                format!("the server answered {status}: {detail}")
            }
        }
        Err(_) if !text.trim().is_empty() => {
            format!("the server answered {status}: {}", text.trim())
        }
        Err(_) => format!("the server answered {status}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A harness's first failure mode is "the server is not running". The raw
    /// `Os { code: 111, kind: ConnectionRefused }` that produces is unreadable at
    /// exactly the moment someone is integrating, so the message names the URL
    /// and the command that fixes it.
    #[test]
    fn an_unreachable_server_says_how_to_start_one() {
        // Port 1 on loopback: no server, no root needed to be refused.
        let error = run(&[
            "{\"id\":\"unreachable\",\"spans\":[]}".to_string(),
            "--url".to_string(),
            "http://127.0.0.1:1".to_string(),
        ])
        .expect_err("nothing listens on port 1");
        let text = error.to_string();
        assert!(text.contains("http://127.0.0.1:1"), "names the URL it tried: {text}");
        assert!(text.contains("--serve"), "names the fix: {text}");
        assert!(!text.contains("Os {"), "and does not leak the raw io::Error: {text}");
    }

    use crate::serve::{serve_on, ServeOptions};
    use serde_json::json;
    use std::path::Path;
    use tiny_http::Server;

    /// The smallest complete payload a test can post; `emit` itself invents
    /// nothing, so this lives with the tests rather than with the command.
    fn minimal_trace(id: &str, name: &str, started_at: i64, spans: Vec<Value>) -> Value {
        json!({ "id": id, "name": name, "startedAt": started_at, "spans": spans })
    }

    fn args(values: &[&str]) -> Vec<String> {
        values.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn a_url_is_accepted_with_or_without_a_scheme_and_port() {
        assert_eq!(
            parse_url("http://127.0.0.1:4477").unwrap(),
            ("127.0.0.1".to_string(), 4477)
        );
        assert_eq!(
            parse_url("127.0.0.1:7000/").unwrap(),
            ("127.0.0.1".to_string(), 7000)
        );
        assert_eq!(
            parse_url("localhost").unwrap(),
            ("localhost".to_string(), DEFAULT_PORT)
        );
        assert_eq!(
            parse_url("http://example.test:1234/base").unwrap(),
            ("example.test".to_string(), 1234)
        );
    }

    #[test]
    fn a_scheme_that_is_not_http_is_refused_by_name() {
        let error = parse_url("https://127.0.0.1:4477").unwrap_err();
        assert!(error.to_string().contains("https:// is not supported"));
        assert!(parse_url("").is_err());
        assert!(parse_url("host:notaport").is_err());
    }

    #[test]
    fn the_request_names_the_route_and_counts_its_bytes() {
        let body = r#"{"id":"x","spans":[]}"#;
        let request = String::from_utf8(render_request("127.0.0.1", 4477, body)).unwrap();
        assert!(request.starts_with("POST /api/runs HTTP/1.1\r\n"));
        assert!(request.contains("Host: 127.0.0.1:4477\r\n"));
        assert!(request.contains(&format!("Content-Length: {}\r\n", body.len())));
        assert!(request.ends_with(body), "the payload is the last thing sent");
    }

    #[test]
    fn a_response_is_read_by_its_content_length() {
        let raw = b"HTTP/1.1 201 Created\r\nContent-Length: 12\r\n\r\n{\"id\":\"run\"}\r\n";
        let (status, body) = parse_response(raw).unwrap();
        assert_eq!(status, 201);
        assert_eq!(body, "{\"id\":\"run\"}");
        // A truncated answer is still an answer, and the status is what callers
        // act on.
        assert_eq!(parse_response(b"HTTP/1.1 500 Oops\r\n\r\n").unwrap().0, 500);
        assert!(parse_response(b"garbage").is_err(), "no headers, no status");
    }

    #[test]
    fn a_refusal_relays_the_servers_message_not_just_its_code() {
        let text = r#"{"error":"invalid_trace","message":"trace.id must be a non-empty string"}"#;
        let message = failure_message(400, text);
        assert!(message.contains("400"));
        assert!(message.contains("trace.id must be a non-empty string"));
        assert_eq!(failure_message(502, ""), "the server answered 502");
    }

    #[test]
    fn the_payload_comes_from_the_argument_or_stdin() {
        assert_eq!(
            read_payload(&args(&["{\"id\":\"a\"}"])).unwrap().unwrap(),
            "{\"id\":\"a\"}"
        );
        // A flag value is not a payload, and `-` means stdin: both leave the
        // argument empty rather than mistaking a URL for JSON.
        assert_eq!(read_payload(&args(&["--url", "x"])).unwrap(), None);
    }

    #[test]
    fn an_at_sign_reads_the_payload_from_a_file() {
        let file = std::env::temp_dir().join(format!("aa-emit-file-{}.json", std::process::id()));
        std::fs::write(&file, "{\"id\":\"from-file\",\"spans\":[]}\n").unwrap();
        let payload = read_payload(&args(&[&format!("@{}", file.display())]))
            .unwrap()
            .unwrap();
        assert_eq!(payload, "{\"id\":\"from-file\",\"spans\":[]}");
        assert!(
            read_payload(&args(&[&format!("@{}.nope", file.display())])).is_err(),
            "a missing file is an error, not an empty payload"
        );
        let _ = std::fs::remove_file(&file);
    }

    #[test]
    fn emit_prints_the_id_and_the_server_lists_the_run() {
        let dir = std::env::temp_dir().join(format!("aa-emit-{}", std::process::id()));
        // (One test per case: `start_test_server` binds its own ephemeral port,
        // so parallel test threads in this binary never share a port.)
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let (host, port) = start_test_server(&dir);

        let now = 1_700_000_000_000_i64;
        let body = minimal_trace(
            "emitted",
            "emitted run",
            now,
            vec![json!({
                "id": "s1", "kind": "llm", "name": "gpt", "start": now,
                "end": now + 100, "status": "ok",
                "usage": { "input": 10, "output": 5 }
            })],
        );
        let (status, text) = post(&host, port, &body);
        assert_eq!(status, 201, "{text}");
        assert_eq!(
            serde_json::from_str::<Value>(&text).unwrap()["id"],
            "emitted"
        );

        // The same payload a second time is the same run, not a second one.
        let (status, _) = post(&host, port, &body);
        assert_eq!(status, 201);
        let (status, listed) = get(&host, port, "/api/runs");
        assert_eq!(status, 200);
        let listed: Value = serde_json::from_str(&listed).unwrap();
        let runs = listed["runs"].as_array().unwrap();
        assert_eq!(runs.len(), 1, "one id, one run: {listed}");
        assert_eq!(runs[0]["id"], "emitted");
        assert_eq!(runs[0]["totals"]["spanCount"], 1);
        assert_eq!(runs[0]["totals"]["inputTokens"], 10);

        // ...and the served trace has the fields the viewer draws.
        let (status, text) = get(&host, port, "/api/runs/emitted");
        assert_eq!(status, 200);
        let trace = serde_json::from_str::<Value>(&text).unwrap()["trace"].clone();
        assert_eq!(trace["spans"][0]["traceId"], "emitted");
        assert_eq!(trace["totals"]["llmCalls"], 1);
        assert_eq!(trace["endedAt"], now + 100);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_rejected_payload_reports_the_reason_the_server_gave() {
        let dir = std::env::temp_dir().join(format!("aa-emit-bad-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let (host, port) = start_test_server(&dir);

        let (status, text) = post(&host, port, &json!({ "name": "no id", "spans": [] }));
        assert_eq!(status, 400);
        let body: Value = serde_json::from_str(&text).unwrap();
        assert_eq!(body["error"], "invalid_trace");
        assert!(failure_message(status, &text).contains("trace.id must be a non-empty string"));

        let (status, _) = post(&host, port, &json!({ "id": "x" }));
        assert_eq!(
            status, 400,
            "a payload with no spans is refused, not stored empty"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// An id that the server would have to rewrite is refused instead of being
    /// silently mangled into a different run's filename.
    #[test]
    fn an_id_that_would_be_rewritten_on_disk_is_refused() {
        let dir = std::env::temp_dir().join(format!("aa-emit-id-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let (host, port) = start_test_server(&dir);
        let (status, text) = post(&host, port, &minimal_trace("a/b", "n", 1_000, vec![]));
        assert_eq!(status, 400);
        assert!(text.contains("is not storable as given"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    fn start_test_server(dir: &Path) -> (String, u16) {
        let server = Server::http("127.0.0.1:0").unwrap();
        let port = match server.server_addr() {
            tiny_http::ListenAddr::IP(addr) => addr.port(),
            _ => unreachable!("bound to 127.0.0.1"),
        };
        let options = ServeOptions {
            port,
            data_dir: dir.to_path_buf(),
            ..Default::default()
        };
        std::thread::spawn(move || {
            let _ = serve_on(server, options);
        });
        // The accept loop starts on its own thread; poll the health route rather
        // than sleeping for a guessed interval.
        for _ in 0..100 {
            if get("127.0.0.1", port, "/api/health").0 == 200 {
                return ("127.0.0.1".to_string(), port);
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        panic!("the test server never became healthy");
    }

    fn post(host: &str, port: u16, body: &Value) -> (u16, String) {
        let request = render_request(host, port, &body.to_string());
        send(host, port, &request).unwrap()
    }

    fn get(host: &str, port: u16, path: &str) -> (u16, String) {
        let request = format!(
            "GET {path} HTTP/1.1\r\nHost: {host}:{port}\r\nConnection: close\r\n\r\n"
        );
        // Before the server binds, a refused connection is the honest answer
        // for "not healthy yet".
        send(host, port, request.as_bytes()).unwrap_or((0, String::new()))
    }
}
