//! Reading pi session JSONL — the same source `packages/pi-trace` reads.
//!
//! Two things make this small in Rust:
//!
//! 1. Sessions are append-only JSONL. A live viewer never needs to re-parse a
//!    file: it remembers a byte offset, reads the tail, and keeps the partial
//!    last line in a buffer. That is the whole "real time" story.
//! 2. pi writes a parent id on every entry, so the instruction tree is already
//!    in the data. Building it is a parent -> children map, not a heuristic.
//!
//! Loose typing is deliberate. `serde_json::Value` + `.get()` mirrors the
//! TypeScript `raw.ts` guards: an entry type pi adds tomorrow must not stop the
//! viewer from rendering the ones it understands.

use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use chrono::{DateTime, FixedOffset};
use serde_json::Value;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Role {
    User,
    Assistant,
    ToolResult,
    System,
    Other,
}

#[derive(Debug, Clone)]
pub struct ToolCall {
    pub name: String,
    pub args: String,
}

#[derive(Debug, Clone)]
pub struct Entry {
    pub id: String,
    pub parent: Option<String>,
    /// Entry timestamp: for an assistant message this is when the response
    /// ARRIVED. `msg_ts` is when the request STARTED. The gap is latency.
    pub ts: i64,
    pub msg_ts: Option<i64>,
    pub role: Role,
    pub entry_type: String,
    pub duration_ms: Option<i64>,
    pub tool: Option<String>,
    pub is_error: bool,
    pub model: Option<String>,
    pub stop: Option<String>,
    pub tokens: Option<u64>,
    pub cost: Option<f64>,
    pub preview: String,
    pub detail: String,
    pub thinking: Vec<String>,
    pub tool_calls: Vec<ToolCall>,
    pub images: usize,
    pub text_blocks: usize,
}

impl Entry {
    /// Wall time the span covers, preferring the duration pi recorded and
    /// falling back to the two-clock derivation the TypeScript adapter uses.
    pub fn span_ms(&self) -> Option<i64> {
        self.duration_ms.or_else(|| {
            // `checked_sub`: a bad line can set `ts` to 0 (an unparsable entry
            // timestamp defaults) and `msg_ts` to i64::MIN, and the plain
            // subtraction panics in a debug build before `.filter` ever runs.
            // Release builds wrap and then report a nonsense duration.
            self.msg_ts
                .and_then(|m| self.ts.checked_sub(m))
                .filter(|d| *d >= 0 && *d < 86_400_000)
        })
    }
}

#[derive(Debug, Default)]
pub struct Totals {
    pub input: u64,
    pub output: u64,
    pub cache_read: u64,
    pub cached: bool,
    pub cost: f64,
    pub llm_calls: u32,
    pub tool_calls: u32,
    pub errors: u32,
}

pub struct Session {
    pub path: PathBuf,
    pub id: String,
    pub cwd: String,
    pub file_name: String,
    pub version: Option<u64>,
    pub entries: Vec<Entry>,
    pub by_id: HashMap<String, usize>,
    pub totals: Totals,
    pub offset: u64,
    pending: Vec<u8>,
    /// `(dev, ino)` of the file the current `offset` was read from. Length and
    /// mtime alone cannot tell a rotation from an append: a new file larger than
    /// the old offset resumes mid-line and silently drops entries, and a
    /// same-length rewrite leaves a stale entry in memory. A changed identity is
    /// the only signal that the bytes at `offset` are not ours.
    identity: Option<(u64, u64)>,
    /// The last complete line consumed, for `read_last_line` comparisons.
    last_line: Vec<u8>,
    pub mtime: SystemTime,
    pub bad_lines: u32,
    pub lines: u32,
    pub model: Option<String>,
}

/// `(dev, ino)` on unix; `None` where the platform has no such identity, which
/// leaves the length/mtime checks as the only guard (the previous behaviour).
fn file_identity(meta: &fs::Metadata) -> Option<(u64, u64)> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        Some((meta.dev(), meta.ino()))
    }
    #[cfg(not(unix))]
    {
        let _ = meta;
        None
    }
}

/// How far back `read_last_line` looks for the start of a line. A witness longer
/// than this compares the line's tail, which is still enough to tell one file's
/// last line from another's.
const LAST_LINE_WITNESS: usize = 8192;

impl Session {
    pub fn file_name_of(path: &Path) -> String {
        path.file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_default()
    }

    /// Short id used in the UI: the session uuid tail, which is what
    /// distinguishes two sessions started in the same minute.
    pub fn short_id(&self) -> String {
        let id = self.id.rsplit('-').next().unwrap_or(&self.id);
        let tail: String = id
            .chars()
            .rev()
            .take(6)
            .collect::<Vec<_>>()
            .into_iter()
            .rev()
            .collect();
        if tail.is_empty() {
            self.file_name.chars().take(6).collect()
        } else {
            tail
        }
    }

    pub fn project(&self) -> String {
        let cwd = Path::new(&self.cwd);
        cwd.file_name()
            .map(|n| n.to_string_lossy().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| self.cwd.clone())
    }

    pub fn age(&self) -> Duration {
        SystemTime::now()
            .duration_since(self.mtime)
            .unwrap_or_default()
    }

    pub fn is_live(&self) -> bool {
        self.age() < Duration::from_secs(5)
    }

    /// What the agent is doing right now, inferred from the last entry. This is
    /// the one thing a live viewer must get right: "is it thinking, waiting on a
    /// tool, or done".
    pub fn activity(&self) -> &'static str {
        match self.entries.last() {
            None => "empty",
            Some(e) => match e.role {
                Role::User => "queued",
                Role::Assistant => match e.stop.as_deref() {
                    Some("toolUse") => "tool",
                    Some("error") => "error",
                    _ => "turn done",
                },
                Role::ToolResult => "thinking",
                _ => "meta",
            },
        }
    }

    /// Read a session from scratch (file already complete).
    pub fn load(path: &Path) -> std::io::Result<Self> {
        let file_name = Self::file_name_of(path);
        let id = file_name
            .split_once('_')
            .map(|(_, uuid)| uuid.trim_end_matches(".jsonl").to_string())
            .unwrap_or_else(|| file_name.trim_end_matches(".jsonl").to_string());
        let mut s = Session {
            path: path.to_path_buf(),
            id,
            cwd: String::new(),
            file_name,
            version: None,
            entries: Vec::new(),
            by_id: HashMap::new(),
            totals: Totals::default(),
            offset: 0,
            pending: Vec::new(),
            identity: None,
            last_line: Vec::new(),
            mtime: SystemTime::UNIX_EPOCH,
            bad_lines: 0,
            lines: 0,
            model: None,
        };
        s.refresh();
        Ok(s)
    }

    pub fn reset(&mut self) {
        self.entries.clear();
        self.by_id.clear();
        self.totals = Totals::default();
        self.offset = 0;
        self.pending.clear();
        self.identity = None;
        self.last_line.clear();
        self.bad_lines = 0;
        self.lines = 0;
    }

    /// Read only what is new. Returns how many entries were added.
    ///
    /// Invariant: `offset` always points at a line boundary, because complete
    /// lines are the only thing we consume. An incomplete tail stays in
    /// `pending`, so a UTF-8 character split across two reads can never be
    /// mis-decoded.
    pub fn refresh(&mut self) -> usize {
        let meta = match fs::metadata(&self.path) {
            Ok(m) => m,
            Err(_) => return 0,
        };
        let len = meta.len();
        let mtime = meta.modified().unwrap_or(SystemTime::UNIX_EPOCH);
        let identity = file_identity(&meta);
        // Bytes already held in `pending` are past `offset` but not consumed, so
        // the read position is offset + pending. Getting this wrong re-reads the
        // unfinished tail and duplicates the line when it finally completes.
        let consumed_at = self.offset + self.pending.len() as u64;
        // A different file (rotation, rename, `cp` over) invalidates `offset`
        // entirely, whether it shrank or not: a larger replacement resumes at a
        // byte that is not a line boundary and drops the entries before it.
        let rotated = matches!((self.identity, identity), (Some(seen), Some(now)) if seen != now);
        if rotated || len < consumed_at {
            self.reset();
        }
        // Same length, but the mtime moved: an append always grows the file, so a
        // rewrite in place (editor, `sed -i`, `cp` over) landed at the exact same
        // size. Without this the stale entries stay in memory.
        let same_length = len == self.offset + self.pending.len() as u64;
        let rewritten = same_length && self.lines > 0 && mtime != self.mtime;
        // A truncate-then-regrow past the old offset keeps the inode and leaves
        // `len` larger than what was consumed, which looks exactly like an append.
        // Neither the byte before `offset` nor a fixed-size window ending there
        // tells them apart -- session lines are templated, so their tails
        // coincide. Re-reading the last complete line does, and it costs one line
        // per refresh.
        let spliced = !same_length
            && !self.last_line.is_empty()
            && self.read_last_line().as_deref() != Some(self.last_line.as_slice());
        if rewritten || spliced {
            self.reset();
        }
        // Record the identity of the file we are about to read from, after any
        // reset, so the next refresh compares against this one.
        if let Some(now) = identity {
            self.identity = Some(now);
        }
        if same_length && !rewritten {
            self.mtime = mtime;
            return 0;
        }

        let mut file = match File::open(&self.path) {
            Ok(f) => f,
            Err(_) => return 0,
        };
        if file
            .seek(SeekFrom::Start(self.offset + self.pending.len() as u64))
            .is_err()
        {
            return 0;
        }
        let mut buf = Vec::new();
        if file.read_to_end(&mut buf).is_err() {
            return 0;
        }
        let start = self.entries.len();
        self.pending.extend_from_slice(&buf);

        // Take the complete lines out of `pending` before parsing: parsing
        // borrows `self` mutably, so the bytes cannot be borrowed from it.
        let mut consumed = 0usize;
        let mut complete: Vec<Vec<u8>> = Vec::new();
        while let Some(pos) = self.pending[consumed..].iter().position(|b| *b == b'\n') {
            let line_end = consumed + pos;
            if line_end > consumed {
                complete.push(self.pending[consumed..line_end].to_vec());
            }
            consumed = line_end + 1;
        }
        for line in &complete {
            self.ingest_line(line);
        }
        self.pending.drain(..consumed);
        self.offset += consumed as u64;
        // Remember what we consumed, so a regrown file can be told from an append.
        if let Some(line) = self.read_last_line() {
            self.last_line = line;
        }
        self.mtime = mtime;
        self.entries.len() - start
    }

    /// The complete line that ends just before `offset`, if it can be read.
    ///
    /// A truncate-then-regrow past `offset` on the same inode looks exactly like
    /// an append: same identity, a longer file, a newer mtime. Neither the byte
    /// before `offset` nor a fixed-size window ending there distinguishes them --
    /// session lines are templated and their tails coincide. The last complete
    /// line does distinguish them, and reading it costs one line per refresh.
    fn read_last_line(&self) -> Option<Vec<u8>> {
        if self.offset == 0 {
            return None;
        }
        let start = self.offset.saturating_sub(LAST_LINE_WITNESS as u64);
        let mut file = File::open(&self.path).ok()?;
        file.seek(SeekFrom::Start(start)).ok()?;
        let mut buf = Vec::new();
        file.take(self.offset - start).read_to_end(&mut buf).ok()?;
        // `offset` sits just past the newline that ended the line, so drop that
        // newline and take what follows the one before it.
        if buf.last() == Some(&b'\n') {
            buf.pop();
        }
        let from = buf.iter().rposition(|b| *b == b'\n').map_or(0, |p| p + 1);
        Some(buf[from..].to_vec())
    }

    fn ingest_line(&mut self, line: &[u8]) {
        self.lines += 1;
        // A stray byte inside a JSON string is replaced by U+FFFD by
        // `from_utf8_lossy`, and the line then parses *successfully* with mangled
        // content -- silently, because `bad_lines` never moves. A line that is not
        // UTF-8 is a bad line, the same as one that is not JSON.
        let text = match std::str::from_utf8(line) {
            Ok(text) => text,
            Err(_) => {
                self.bad_lines += 1;
                return;
            }
        };
        let value: Value = match serde_json::from_str(text.trim()) {
            Ok(v) => v,
            Err(_) => {
                self.bad_lines += 1;
                return;
            }
        };
        self.ingest_value(&value);
    }

    fn ingest_value(&mut self, v: &Value) {
        let entry_type = v.get("type").and_then(Value::as_str).unwrap_or("unknown");
        if entry_type == "session" {
            if let Some(id) = v.get("id").and_then(Value::as_str) {
                self.id = id.to_string();
            }
            self.cwd = v
                .get("cwd")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            self.version = v.get("version").and_then(Value::as_u64);
            return;
        }

        let ts = v
            .get("timestamp")
            .and_then(Value::as_str)
            .and_then(parse_iso_ms)
            .unwrap_or_default();
        let id = v
            .get("id")
            .and_then(Value::as_str)
            .map(str::to_string)
            .unwrap_or_else(|| format!("{}@{}", entry_type, ts));
        let parent = v
            .get("parentId")
            .and_then(Value::as_str)
            .map(str::to_string);

        let mut entry = Entry {
            id: id.clone(),
            parent,
            ts,
            msg_ts: None,
            role: Role::Other,
            entry_type: entry_type.to_string(),
            duration_ms: None,
            tool: None,
            is_error: false,
            model: None,
            stop: None,
            tokens: None,
            cost: None,
            preview: String::new(),
            detail: String::new(),
            thinking: Vec::new(),
            tool_calls: Vec::new(),
            images: 0,
            text_blocks: 0,
        };

        if let Some(message) = v.get("message") {
            entry.msg_ts = message.get("timestamp").and_then(Value::as_i64);
            entry.duration_ms = message.get("durationMs").and_then(Value::as_i64);
            let role = message
                .get("role")
                .and_then(Value::as_str)
                .unwrap_or("other");
            entry.role = match role {
                "user" => Role::User,
                "assistant" => Role::Assistant,
                "toolResult" => Role::ToolResult,
                "system" => Role::System,
                _ => Role::Other,
            };
            entry.model = message
                .get("model")
                .and_then(Value::as_str)
                .map(str::to_string)
                .or_else(|| {
                    message
                        .get("responseModel")
                        .and_then(Value::as_str)
                        .map(str::to_string)
                });
            if let Some(m) = &entry.model {
                self.model = Some(m.clone());
            }
            entry.stop = message
                .get("stopReason")
                .and_then(Value::as_str)
                .map(str::to_string);
            entry.tool = message
                .get("toolName")
                .and_then(Value::as_str)
                .map(str::to_string);
            entry.is_error = message
                .get("isError")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            if let Some(usage) = message.get("usage") {
                let input = usage.get("input").and_then(Value::as_u64).unwrap_or(0);
                let output = usage.get("output").and_then(Value::as_u64).unwrap_or(0);
                let cache_read = usage.get("cacheRead").and_then(Value::as_u64).unwrap_or(0);
                let total = usage
                    .get("totalTokens")
                    .and_then(Value::as_u64)
                    .unwrap_or(input + output);
                let cost = usage
                    .get("cost")
                    .and_then(|c| c.get("total"))
                    .and_then(Value::as_f64)
                    .unwrap_or(0.0);
                entry.tokens = Some(total);
                entry.cost = Some(cost);
                self.totals.input += input;
                self.totals.output += output;
                self.totals.cache_read += cache_read;
                self.totals.cost += cost;
                self.totals.cached = self.totals.cache_read > 0;
            }
            if entry.role == Role::Assistant {
                self.totals.llm_calls += 1;
            }
            if entry.role == Role::ToolResult {
                self.totals.tool_calls += 1;
                if entry.is_error {
                    self.totals.errors += 1;
                }
            }
            read_blocks(message, &mut entry);
        } else if entry_type == "model_change" {
            entry.model = v.get("modelId").and_then(Value::as_str).map(str::to_string);
            entry.preview = format!("model → {}", entry.model.clone().unwrap_or_default());
            entry.detail = entry.preview.clone();
        } else if entry_type == "compaction" {
            let before = v.get("tokensBefore").and_then(Value::as_u64).unwrap_or(0);
            entry.preview = format!("compaction · {} tokens summarized", before);
            entry.detail = entry.preview.clone();
        } else if entry_type == "context_edit" {
            entry.preview = "context edit".to_string();
            entry.detail = entry.preview.clone();
        } else if entry_type == "label" || entry_type == "session_info" {
            entry.preview = entry_type.to_string();
            entry.detail = v.to_string();
        } else {
            entry.preview = entry_type.to_string();
            entry.detail = entry.preview.clone();
        }

        if entry.preview.is_empty() {
            entry.preview = summarize(&entry);
        }
        if entry.detail.is_empty() {
            entry.detail = entry.preview.clone();
        }
        self.by_id.insert(id, self.entries.len());
        self.entries.push(entry);
    }

    /// Children of every entry, resolved against the current entry list.
    #[allow(dead_code)]
    pub fn children_map(&self) -> HashMap<Option<&str>, Vec<usize>> {
        let mut map: HashMap<Option<&str>, Vec<usize>> = HashMap::new();
        let known: HashSet<&str> = self.entries.iter().map(|e| e.id.as_str()).collect();
        for (i, e) in self.entries.iter().enumerate() {
            // An orphan (parent compacted away) must still render: attach to root.
            let key = match e.parent.as_deref() {
                Some(p) if known.contains(p) => Some(p),
                _ => None,
            };
            map.entry(key).or_default().push(i);
        }
        map
    }
}

fn parse_iso_ms(s: &str) -> Option<i64> {
    DateTime::<FixedOffset>::parse_from_rfc3339(s)
        .ok()
        .map(|d| d.timestamp_millis())
}

fn read_blocks(message: &Value, entry: &mut Entry) {
    let Some(content) = message.get("content") else {
        entry.preview = String::new();
        return;
    };
    let mut texts: Vec<String> = Vec::new();
    let blocks = match content {
        Value::Array(items) => items.clone(),
        Value::String(s) => {
            texts.push(s.clone());
            Vec::new()
        }
        _ => Vec::new(),
    };
    for block in &blocks {
        match block.get("type").and_then(Value::as_str).unwrap_or("") {
            "text" => {
                entry.text_blocks += 1;
                if let Some(t) = block.get("text").and_then(Value::as_str) {
                    texts.push(t.to_string());
                }
            }
            "thinking" => {
                if let Some(t) = block.get("thinking").and_then(Value::as_str) {
                    entry.thinking.push(clip(t, 2000));
                }
            }
            "toolCall" => {
                let name = block
                    .get("name")
                    .and_then(Value::as_str)
                    .unwrap_or("tool")
                    .to_string();
                let args = block.get("arguments").map(preview_args).unwrap_or_default();
                entry.tool_calls.push(ToolCall { name, args });
            }
            "image" => entry.images += 1,
            other => {
                if !other.is_empty() {
                    entry.text_blocks += 1;
                }
            }
        }
    }
    let joined = texts.join("\n");
    entry.preview = first_line(&joined).unwrap_or_default();
    entry.detail = clip(&joined, 6000);
}

fn preview_args(args: &Value) -> String {
    match args {
        Value::Object(map) => {
            // Show the one field that identifies the call: command, path, query.
            for key in ["command", "path", "file", "query", "pattern", "url", "goal"] {
                if let Some(v) = map.get(key).and_then(Value::as_str) {
                    return clip(first_line(v).unwrap_or_default().as_str(), 90);
                }
            }
            let keys: Vec<&str> = map.keys().map(String::as_str).take(4).collect();
            keys.join(",")
        }
        Value::String(s) => clip(s, 90),
        _ => String::new(),
    }
}

fn summarize(entry: &Entry) -> String {
    match entry.role {
        Role::Assistant => {
            if let Some(call) = entry.tool_calls.first() {
                format!("→ {}", call.name)
            } else if entry.text_blocks > 0 {
                "assistant".to_string()
            } else if !entry.thinking.is_empty() {
                "thinking".to_string()
            } else {
                "assistant".to_string()
            }
        }
        Role::ToolResult => format!(
            "{} result",
            entry.tool.clone().unwrap_or_else(|| "tool".to_string())
        ),
        Role::User => "user".to_string(),
        Role::System => "system prompt".to_string(),
        _ => entry.entry_type.clone(),
    }
}

pub fn first_line(s: &str) -> Option<String> {
    s.lines()
        .map(str::trim)
        .find(|l| !l.is_empty())
        .map(str::to_string)
}

pub fn clip(s: &str, max: usize) -> String {
    if s.chars().count() <= max {
        s.to_string()
    } else {
        let mut out: String = s.chars().take(max).collect();
        out.push('…');
        out
    }
}

/// The watched directory: every project subtree under it holds session files.
pub struct Store {
    pub root: PathBuf,
    pub sessions: Vec<Session>,
    pub scanned: u32,
    pub parsed_lines: u32,
}

impl Store {
    pub fn new(root: PathBuf) -> Self {
        Store {
            root,
            sessions: Vec::new(),
            scanned: 0,
            parsed_lines: 0,
        }
    }

    /// Stat-driven refresh. The filesystem watcher is only a *hint*; the source
    /// of truth is `len` + `mtime`. That way a dropped or coalesced event can
    /// never leave a stale view, which is the failure mode of watch-only designs.
    pub fn scan(&mut self) -> bool {
        self.scanned += 1;
        let mut changed = false;
        let files = self.list_files();
        let mut seen: HashSet<PathBuf> = HashSet::new();
        for path in files {
            seen.insert(path.clone());
            match self.sessions.iter().position(|s| s.path == path) {
                Some(idx) => {
                    let added = self.sessions[idx].refresh();
                    if added > 0 {
                        self.parsed_lines += added as u32;
                        changed = true;
                    }
                }
                None => {
                    if let Ok(session) = Session::load(&path) {
                        self.parsed_lines += session.lines;
                        self.sessions.push(session);
                        changed = true;
                    }
                }
            }
        }
        let before = self.sessions.len();
        self.sessions.retain(|s| seen.contains(&s.path));
        if self.sessions.len() != before {
            changed = true;
        }
        if changed {
            self.sessions.sort_by_key(|session| session.mtime);
        }
        changed
    }

    fn list_files(&self) -> Vec<PathBuf> {
        let mut out = Vec::new();
        let Ok(projects) = fs::read_dir(&self.root) else {
            return out;
        };
        for project in projects.flatten() {
            let p = project.path();
            if !p.is_dir() {
                continue;
            }
            let Ok(entries) = fs::read_dir(&p) else {
                continue;
            };
            for entry in entries.flatten() {
                let path = entry.path();
                if path.extension().and_then(|e| e.to_str()) == Some("jsonl") {
                    out.push(path);
                }
            }
        }
        out
    }

    pub fn live_count(&self) -> usize {
        self.sessions.iter().filter(|s| s.is_live()).count()
    }

    pub fn totals(&self) -> Totals {
        let mut t = Totals::default();
        for s in &self.sessions {
            t.input += s.totals.input;
            t.output += s.totals.output;
            t.cache_read += s.totals.cache_read;
            t.cost += s.totals.cost;
            t.llm_calls += s.totals.llm_calls;
            t.tool_calls += s.totals.tool_calls;
            t.errors += s.totals.errors;
        }
        t.cached = t.cache_read > 0;
        t
    }
}

pub fn default_root() -> PathBuf {
    match std::env::var("PI_SESSIONS_ROOT") {
        Ok(dir) => PathBuf::from(dir),
        Err(_) => {
            let home = std::env::var("HOME").unwrap_or_else(|_| ".".to_string());
            PathBuf::from(home).join(".pi/agent/sessions")
        }
    }
}
