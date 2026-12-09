//! Session file discovery. Port of `packages/pi-trace/src/discover.ts`.
//!
//! pi stores sessions as `~/.pi/agent/sessions/--<encoded-cwd>--/<timestamp>_<id>.jsonl`.
//! The directory name is a lossy encoding of the cwd, so the real cwd is read from
//! each file's header instead of being decoded from the path.

use std::fs;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use serde::{Deserialize, Serialize};

use crate::adapt::{adapt_session, parse_session_text, AdapterOptions};
use crate::model::Trace;

/// One row of `/api/sessions`: a session file on disk, stat-ed but not parsed.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionFileInfo {
    /// Absolute path to the `.jsonl` file.
    pub file: String,
    /// Encoded project directory name, e.g. `--home-user-code-demo--`.
    pub project: String,
    /// Best-effort cwd; from the directory encoding until the header is read.
    pub cwd_guess: String,
    pub session_id: String,
    pub mtime_ms: i64,
    pub size_bytes: u64,
}

/// `~/.pi/agent/sessions`.
pub fn default_sessions_root() -> PathBuf {
    let home = std::env::var("HOME").unwrap_or_else(|_| "/".to_string());
    PathBuf::from(home).join(".pi").join("agent").join("sessions")
}

/// Decode `--home-user-code-demo--` back into `/home/user/code/demo`.
///
/// Lossy by construction (a path with a literal `-` decodes wrong), which is why
/// the header cwd wins whenever it can be read.
pub fn decode_project_dir(dir_name: &str) -> String {
    let trimmed = dir_name.trim_start_matches("--").trim_end_matches("--");
    if trimmed.is_empty() {
        return "/".to_string();
    }
    format!("/{}", trimmed.replace('-', "/"))
}

/// List every session file under a root, newest first. Cheap: stats only.
pub fn list_session_files(root: &Path) -> Vec<SessionFileInfo> {
    let mut out: Vec<SessionFileInfo> = Vec::new();
    let read = match fs::read_dir(root) {
        Ok(r) => r,
        Err(_) => return out,
    };
    let mut projects: Vec<(String, PathBuf)> = Vec::new();
    for entry in read.flatten() {
        if let Ok(name) = entry.file_name().into_string() {
            projects.push((name, entry.path()));
        }
    }
    for (project, project_dir) in projects {
        let files = match fs::read_dir(&project_dir) {
            Ok(r) => r,
            Err(_) => continue,
        };
        for entry in files.flatten() {
            let file_name = match entry.file_name().into_string() {
                Ok(n) => n,
                Err(_) => continue,
            };
            if !file_name.ends_with(".jsonl") {
                continue;
            }
            let full = project_dir.join(&file_name);
            let meta = match fs::metadata(&full) {
                Ok(m) => m,
                Err(_) => continue,
            };
            if !meta.is_file() {
                continue;
            }
            let mtime_ms = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as i64)
                .unwrap_or(0);
            out.push(SessionFileInfo {
                file: full.to_string_lossy().to_string(),
                project: project.clone(),
                cwd_guess: decode_project_dir(&project),
                session_id: file_name.trim_end_matches(".jsonl").to_string(),
                mtime_ms,
                size_bytes: meta.len(),
            });
        }
    }
    out.sort_by(|a, b| b.mtime_ms.cmp(&a.mtime_ms));
    out
}

/// Read and normalize one session file into a trace.
pub fn load_session_trace(file: &Path) -> std::io::Result<Trace> {
    let text = fs::read_to_string(file)?;
    let raw = parse_session_text(&text);
    let adapted = adapt_session(
        &raw,
        &AdapterOptions {
            file: Some(file.to_string_lossy().to_string()),
            trace_id: None,
        },
    );
    let mut trace = adapted.trace;
    if trace.name.trim().is_empty() {
        let stem = file.file_stem().map(|s| s.to_string_lossy().to_string()).unwrap_or_default();
        trace.name = stem;
    }
    Ok(trace)
}

/// Pick the newest session file for a cwd (or globally).
///
/// Matching a cwd means reading the first line of each candidate: the directory
/// encoding cannot be trusted, the header can.
pub fn newest_session_file(root: &Path, cwd: Option<&str>) -> Option<String> {
    let files = list_session_files(root);
    let first = files.first()?;
    let cwd = match cwd {
        Some(c) if !c.is_empty() => c,
        _ => return Some(first.file.clone()),
    };
    for candidate in &files {
        if let Some(found) = read_header_cwd(&candidate.file) {
            if found == cwd {
                return Some(candidate.file.clone());
            }
        }
    }
    None
}

/// Read the `cwd` from a session file's header line only.
fn read_header_cwd(file: &str) -> Option<String> {
    let f = fs::File::open(file).ok()?;
    let mut reader = BufReader::new(f);
    let mut line = String::new();
    reader.read_line(&mut line).ok()?;
    let parsed: serde_json::Value = serde_json::from_str(line.trim()).ok()?;
    parsed.get("cwd").and_then(|v| v.as_str()).map(str::to_string)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decode_project_dir_round_trips_the_common_shape() {
        assert_eq!(decode_project_dir("--home-user-code-demo--"), "/home/user/code/demo");
        assert_eq!(decode_project_dir("----"), "/");
    }
}
