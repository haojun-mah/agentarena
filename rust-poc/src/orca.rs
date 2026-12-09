//! The second live source: Orca's own view of the environment.
//!
//! pi sessions tell you what each agent is *doing*. They do not tell you which
//! agents *exist*: a worker that has been dispatched but has not written its
//! first JSONL line yet, or one that already exited, is invisible in the session
//! store. Orca keeps that roster, and `orca orchestration worker-list --json`
//! exposes it.
//!
//! Two design notes that matter for the report:
//!
//! * We shell out to the `orca` CLI rather than open `~/.orca/orchestration.db`
//!   directly. The CLI is the documented surface (419 commands, stable JSON) and
//!   the DB is an internal schema that changes between versions; the measured
//!   cost of the CLI is ~200 ms, which is fine on a 2 s poll.
//! * The poll runs on its own thread. A blocking subprocess on the render thread
//!   would stutter the UI; a thread plus a channel makes the cost disappear.
//!
//! Everything here degrades to "no Orca on this machine" — the pi-session view
//! must stand alone.

use std::process::{Command, Stdio};
use std::sync::mpsc::{channel, Receiver, Sender};
use std::thread;
use std::time::Duration;

use serde_json::Value;

#[derive(Debug, Clone, Default)]
pub struct EnvAgent {
    pub dispatch_id: String,
    pub task_id: String,
    /// pi agent string, e.g. `pi/soclaas/x-test-2`.
    pub agent: String,
    /// `ready`, `succeeded`, `failed`, `stopped`, …
    pub state: String,
    /// `live` or `exited`.
    pub liveness: String,
    pub workspace: String,
}

impl EnvAgent {
    pub fn is_live(&self) -> bool {
        self.liveness == "live"
    }

    /// Last path segment of the workspace, which is the part a human recognises.
    pub fn workspace_label(&self) -> String {
        let path = self.workspace.split("::").last().unwrap_or(&self.workspace);
        let path = path.trim_start_matches("folder:");
        path.rsplit('/').next().unwrap_or(path).to_string()
    }

    /// Just the model id, not the whole provider path (`pi/soclaas/x-test-2`).
    pub fn short_agent(&self) -> String {
        self.agent
            .rsplit('/')
            .next()
            .unwrap_or(&self.agent)
            .to_string()
    }
}

pub struct OrcaFeed {
    rx: Receiver<Vec<EnvAgent>>,
    pub enabled: bool,
    pub error: Option<String>,
}

impl OrcaFeed {
    /// Start polling in the background. Returns immediately; the first roster
    /// arrives when it arrives, and the UI simply shows pi sessions until then.
    pub fn start(interval: Duration) -> Self {
        let (tx, rx): (Sender<Vec<EnvAgent>>, Receiver<Vec<EnvAgent>>) = channel();
        let enabled = which_orca().is_some();
        if enabled {
            thread::spawn(move || loop {
                let roster = poll_once();
                if tx.send(roster).is_err() {
                    return; // UI went away
                }
                thread::sleep(interval);
            });
        }
        OrcaFeed {
            rx,
            enabled,
            error: None,
        }
    }

    pub fn try_recv(&self) -> Option<Vec<EnvAgent>> {
        let mut latest = None;
        while let Ok(roster) = self.rx.try_recv() {
            latest = Some(roster);
        }
        latest
    }
}

fn which_orca() -> Option<String> {
    let home = std::env::var("HOME").ok()?;
    let candidates = [
        format!("{}/.orca/cli/bin/orca", home),
        "/usr/local/bin/orca".to_string(),
    ];
    for c in candidates {
        if std::path::Path::new(&c).exists() {
            return Some(c);
        }
    }
    // Fall back to PATH so a different install still works.
    let out = Command::new("sh")
        .args(["-c", "command -v orca"])
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    let path = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if path.is_empty() {
        None
    } else {
        Some(path)
    }
}

fn poll_once() -> Vec<EnvAgent> {
    let Some(bin) = which_orca() else {
        return Vec::new();
    };
    let out = match Command::new(bin)
        .args(["orchestration", "worker-list", "--json"])
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .output()
    {
        Ok(o) => o,
        Err(_) => return Vec::new(),
    };
    let text = String::from_utf8_lossy(&out.stdout);
    parse_workers(&text)
}

/// Split out from `poll_once` so the JSON contract is testable without Orca.
pub fn parse_workers(text: &str) -> Vec<EnvAgent> {
    let Ok(value) = serde_json::from_str::<Value>(text) else {
        return Vec::new();
    };
    let Some(workers) = value
        .get("result")
        .and_then(|r| r.get("workers"))
        .and_then(Value::as_array)
    else {
        return Vec::new();
    };
    workers
        .iter()
        .map(|w| EnvAgent {
            dispatch_id: str_field(w, "dispatchId"),
            task_id: str_field(w, "taskId"),
            agent: str_field(w, "agent"),
            state: str_field(w, "state"),
            liveness: str_field(w, "liveness"),
            workspace: str_field(w, "workspace"),
        })
        .collect()
}

fn str_field(v: &Value, key: &str) -> String {
    v.get(key)
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_the_worker_list_contract() {
        let json = r#"{"ok":true,"result":{"workers":[
          {"dispatchId":"ctx_ef76cea60061","taskId":"task_22f4d199d939","state":"ready",
           "outcome":"in_progress","liveness":"live","agent":"pi/soclaas/x-test-2",
           "workspace":"f34a150d::/home/x/orca/workspaces/agentarena/agentarena-rust-explorer","host":"local"},
          {"dispatchId":"ctx_48be7a058cad","taskId":"task_0753fbec35f7","state":"succeeded",
           "liveness":"exited","agent":"pi","workspace":"folder:4c9eca7c","host":"local"}
        ]}}"#;
        let roster = parse_workers(json);
        assert_eq!(roster.len(), 2);
        assert!(roster[0].is_live());
        assert_eq!(roster[0].short_agent(), "x-test-2");
        assert_eq!(roster[0].workspace_label(), "agentarena-rust-explorer");
        assert_eq!(roster[1].workspace_label(), "4c9eca7c");
        assert!(!roster[1].is_live());
    }

    #[test]
    fn a_missing_orca_is_not_an_error() {
        assert!(parse_workers("").is_empty());
        assert!(parse_workers("<html>500</html>").is_empty());
        assert!(parse_workers(r#"{"ok":false,"error":"nope"}"#).is_empty());
    }
}
