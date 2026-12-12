//! `agentarena` — the native frontend, and the trace server the React viewer uses.
//!
//! One binary, two modes, one core:
//!
//! ```text
//! agentarena                 TUI over ~/.pi/agent/sessions (the primary frontend)
//! agentarena --check         headless parse + turn/step summary, exit 0
//! agentarena --serve         the HTTP API apps/viewer already speaks, :4477
//! agentarena emit PAYLOAD    push one trace from any harness into that API
//! ```
//!
//! Both modes sit on `agentarena-core`; neither reads `orchestration.db`. The
//! server exists so the React viewer can be proven against the Rust core before
//! the composer is touched — that is the whole point of the hybrid verdict.
//!
//! Event loop shape that matters (same as the PoC, now over the core `Store`):
//!
//! ```text
//! notify (FS events)  ─┐
//! tick (250 ms)       ─┼→ rescan (stat + tail-parse) → redraw if dirty
//! key (instant)       ─┘
//! ```
//!
//! The watcher never parses anything and the tick never scans the whole tree:
//! both funnel into the same cheap `Store::scan`, which does a `read_dir` plus a
//! `metadata` per file and only reads bytes for files whose length changed.

use std::io;
use std::path::PathBuf;
use std::sync::mpsc::{channel, Receiver};
use std::time::{Duration, Instant};

use agentarena_core::orca::{self, EnvAgent};
use agentarena_core::resolve::{self, RowKind};
use agentarena_core::session::{self, Store};

use crossterm::event::{self, Event, KeyCode, KeyEvent, KeyModifiers};
use crossterm::{execute, terminal};
use notify::{RecursiveMode, Watcher};
use ratatui::backend::CrosstermBackend;
use ratatui::Terminal;

use crate::ui::{human_age, human_ms, App, Focus};

mod emit;
mod serve;
mod ui;

fn main() -> io::Result<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();

    // `emit` is the one mode that is not about this machine's pi sessions: it is
    // the client half of the push protocol, for a harness that has spans to
    // report and no diary to watch. It is dispatched before the global `--help`
    // so `agentarena emit --help` prints the emitter's usage, not the TUI's.
    if matches!(args.first().map(String::as_str), Some("emit")) {
        return emit::run(&args[1..]);
    }
    if args.iter().any(|a| a == "--help" || a == "-h") {
        help();
        return Ok(());
    }

    let root = flag(&args, "--root").map(PathBuf::from).unwrap_or_else(session::default_root);
    if args.iter().any(|a| a == "--serve") {
        return run_server(&args, root);
    }
    if args.iter().any(|a| a == "--check") {
        return check(&root);
    }
    run_tui(root)
}

fn help() {
    println!(
        "agentarena — live agent/instruction tree from pi sessions\n\n\
         usage: agentarena [--root DIR] [--check]\n\
                agentarena --serve [--port N] [--host ADDR] [--data-dir DIR] [--viewer DIR]\n\
                agentarena emit [PAYLOAD | -] [--url URL] [--id ID] [--dry-run]\n\n\
         --root DIR      sessions root (default $PI_SESSIONS_ROOT or ~/.pi/agent/sessions)\n\
         --check         parse everything once, print a summary, exit 0 (no TUI)\n\
         --serve         run the trace HTTP API on 127.0.0.1:4477 instead of the TUI\n\
         --port N        port for --serve (default 4477)\n\
         --host ADDR     bind address for --serve (default 127.0.0.1)\n\
         --data-dir DIR  where saved runs live (default ./.agentarena)\n\
         --viewer DIR    serve a built apps/viewer/dist from the same origin\n\
         emit            POST one trace-shaped payload to --url, print the run id\n\
                         (protocol: docs/TRACE-PROTOCOL.md)\n\n\
         keys: ↑↓/jk move · tab switch pane · enter fold · f follow · r rescan · q quit"
    );
}

fn flag(args: &[String], name: &str) -> Option<String> {
    args.iter()
        .position(|a| a == name)
        .and_then(|i| args.get(i + 1))
        .cloned()
}

fn run_server(args: &[String], root: PathBuf) -> io::Result<()> {
    let mut options = serve::ServeOptions::default();
    options.sessions_root = root;
    if let Some(port) = flag(args, "--port").and_then(|p| p.parse().ok()) {
        options.port = port;
    }
    if let Some(host) = flag(args, "--host") {
        options.host = host;
    }
    if let Some(dir) = flag(args, "--data-dir") {
        options.data_dir = PathBuf::from(dir);
    }
    if let Some(dir) = flag(args, "--viewer") {
        options.viewer_dir = Some(PathBuf::from(dir));
    }
    serve::serve(options)
}

/// Headless mode: the same parser and store, no terminal. Makes the core
/// testable in CI and around SSH/pipe constraints, and prints the two data-model
/// fixes where they are visible: turns instead of a 1,206-deep indent chain, and
/// durations from `message.durationMs` rather than timestamp gaps.
fn check(root: &PathBuf) -> io::Result<()> {
    let started = Instant::now();
    let mut store = Store::new(root.clone());
    store.scan();
    let elapsed = started.elapsed();
    let totals = store.totals();
    let entries: usize = store.sessions.iter().map(|s| s.entries.len()).sum();
    println!("root:      {}", root.display());
    println!("sessions:  {}", store.sessions.len());
    println!("entries:   {}", entries);
    println!("live now:  {}", store.live_count());
    println!(
        "badlines:  {}",
        store.sessions.iter().map(|s| s.bad_lines).sum::<u32>()
    );
    println!(
        "tokens:    {} in / {} out ({} cached)",
        totals.input, totals.output, totals.cache_read
    );
    println!(
        "calls:     {} llm / {} tools / {} errors · ${:.4}",
        totals.llm_calls, totals.tool_calls, totals.errors, totals.cost
    );
    println!("scan:      {:.1} ms (cold, full parse)", elapsed.as_secs_f64() * 1000.0);

    // Second scan with nothing changed is the hot path a live viewer runs.
    let started = Instant::now();
    for _ in 0..20 {
        store.scan();
    }
    let hot = started.elapsed().as_secs_f64() * 1000.0 / 20.0;
    println!("rescan:    {:.2} ms (warm, unchanged)", hot);

    println!("\nmost recent agents:");
    for s in store.sessions.iter().take(8) {
        println!(
            "  {:<16} {:<10} {:>5} entries {:>8} tok  {}  {}",
            s.project(),
            s.activity(),
            s.entries.len(),
            s.totals.input + s.totals.output,
            human_age(s.age()),
            s.short_id()
        );
    }

    // The projection is the contract both frontends share, so the check prints
    // it exactly as the TUI and the tree endpoint would.
    let biggest = store.sessions.iter().max_by_key(|s| s.entries.len());
    if let Some(s) = biggest {
        let rows = resolve::project(s, &std::collections::HashSet::new());
        let turns = rows.iter().filter(|r| r.kind == RowKind::Turn).count();
        let parallel = rows.iter().filter(|r| r.parallel).count();
        let deepest_chain = chain_depth(s);
        println!(
            "\n{} — {} entries → {} turns / {} steps ({} parallel tool rows); \
             parentId chain would indent {} deep",
            s.project(),
            s.entries.len(),
            turns,
            rows.len() - turns,
            parallel,
            deepest_chain
        );
        for row in rows.iter().take(28) {
            let indent = "  ".repeat(row.depth as usize);
            let tag = match row.kind {
                RowKind::Turn => format!("turn {} ▸ {}", row.turn, row.label),
                RowKind::Step => format!("{}step {}.{} {}", indent, row.turn, row.step, row.label),
                RowKind::Tool => format!("{}└ {}", indent, row.label),
                RowKind::Event => format!("{}· {}", indent, row.label),
            };
            println!(
                "{:<84} {:>7}",
                session::clip(&tag, 84),
                row.duration_ms.map(human_ms).unwrap_or_default()
            );
        }
        if rows.len() > 28 {
            println!("  … {} more rows", rows.len() - 28);
        }
        // Sums of model-declared durations. The old derivation (timestamp gaps)
        // counted a user reading their screen as agent latency, so these two
        // numbers are the visible half of data-model fix #3.
        let claim = resolve::totals(&rows);
        println!(
            "declared:  {} in steps + {} in tools, {} parallel row(s), {} error(s)",
            human_ms(claim.step_ms),
            human_ms(claim.tool_ms),
            claim.parallel_steps,
            claim.errors
        );
    }
    Ok(())
}

/// Depth of the `parentId` ladder an entry sits on: the number the old tree view
/// turned into blank indent. O(n) with memoisation over the children map.
fn chain_depth(session: &session::Session) -> usize {
    let by_id: std::collections::HashMap<&str, usize> = session
        .entries
        .iter()
        .enumerate()
        .map(|(i, e)| (e.id.as_str(), i))
        .collect();
    let mut memo: Vec<Option<usize>> = vec![None; session.entries.len()];
    fn depth(
        index: usize,
        session: &session::Session,
        by_id: &std::collections::HashMap<&str, usize>,
        memo: &mut Vec<Option<usize>>,
    ) -> usize {
        if let Some(d) = memo[index] {
            return d;
        }
        // Guard against a cycle in malformed data: mark before recursing.
        memo[index] = Some(0);
        let parent = session.entries[index]
            .parent
            .as_deref()
            .and_then(|p| by_id.get(p).copied());
        let d = match parent {
            Some(p) if p != index => depth(p, session, by_id, memo) + 1,
            _ => 0,
        };
        memo[index] = Some(d);
        d
    }
    (0..session.entries.len())
        .map(|i| depth(i, session, &by_id, &mut memo))
        .max()
        .unwrap_or(0)
}

fn run_tui(root: PathBuf) -> io::Result<()> {
    let mut app = App::new(root.clone());

    // Orca's roster polls on its own thread; pi sessions come from the watcher.
    // Together they are "all environment agents": roster + activity.
    let feed = if app.poll_orca {
        Some(orca::OrcaFeed::start(Duration::from_secs(2)))
    } else {
        None
    };

    // Watcher only signals "something under root changed". Debouncing is left to
    // the tick: a stat pass 4x/second costs microseconds and absorbs bursts.
    let (tx, rx): (_, Receiver<()>) = channel();
    let mut watcher = notify::recommended_watcher(move |res: notify::Result<notify::Event>| {
        if res.is_ok() {
            let _ = tx.send(());
        }
    })
    .map_err(io::Error::other)?;
    if watcher.watch(&root, RecursiveMode::Recursive).is_err() {
        app.status = format!("watch failed: {}", root.display());
    }

    terminal::enable_raw_mode()?;
    let mut out = io::stdout();
    execute!(out, terminal::EnterAlternateScreen)?;
    let backend = CrosstermBackend::new(out);
    let mut term = Terminal::new(backend)?;
    term.hide_cursor()?;

    let result = event_loop(&mut term, &mut app, &rx, feed.as_ref());
    terminal::disable_raw_mode()?;
    execute!(term.backend_mut(), terminal::LeaveAlternateScreen)?;
    term.show_cursor()?;
    drop(watcher);
    result
}

fn event_loop(
    term: &mut Terminal<CrosstermBackend<io::Stdout>>,
    app: &mut App,
    rx: &Receiver<()>,
    feed: Option<&orca::OrcaFeed>,
) -> io::Result<()> {
    let mut dirty = true;
    let mut last_scan = Instant::now();

    loop {
        // Drain the watcher channel: N events collapse into one rescan.
        let mut got_event = false;
        while rx.try_recv().is_ok() {
            got_event = true;
            app.events += 1;
        }

        // The roster arrives whole; replace it. Cheap: a dozen workers.
        if let Some(feed) = feed {
            if let Some(roster) = feed.try_recv() {
                let live = roster.iter().filter(|a: &&EnvAgent| a.is_live()).count();
                app.env_agents = roster;
                app.env_updated = Some(live as u32);
                dirty = true;
            }
        }

        // Stat pass either from a watcher hint or on the 250 ms heartbeat. The
        // heartbeat exists because notify can miss events (network FS, rotation).
        if got_event || last_scan.elapsed() >= Duration::from_millis(250) {
            last_scan = Instant::now();
            let before: Vec<_> = app
                .store
                .sessions
                .iter()
                .map(|s| (s.path.clone(), s.mtime))
                .collect();
            app.reload();
            app.scans += 1;
            let after: Vec<_> = app
                .store
                .sessions
                .iter()
                .map(|s| (s.path.clone(), s.mtime))
                .collect();
            if before != after {
                dirty = true;
                if app.follow {
                    // Follow the freshest session so a live run stays on screen
                    // without the viewer having to keep clicking.
                    app.session_sel = 0;
                }
            }
        }

        if dirty {
            term.draw(|f| ui::draw(f, app))?;
            dirty = false;
        }

        // Never block longer than the heartbeat.
        if event::poll(Duration::from_millis(60))? {
            match event::read()? {
                Event::Key(key) => {
                    handle_key(app, key);
                    dirty = true;
                }
                Event::Resize(_, _) => dirty = true,
                _ => {}
            }
        }
        if app.quit {
            return Ok(());
        }
    }
}

fn handle_key(app: &mut App, key: KeyEvent) {
    if key.modifiers.contains(KeyModifiers::CONTROL) && key.code == KeyCode::Char('c') {
        app.quit = true;
        return;
    }
    match key.code {
        KeyCode::Char('q') => app.quit = true,
        KeyCode::Down | KeyCode::Char('j') => app.move_sel(1),
        KeyCode::Up | KeyCode::Char('k') => app.move_sel(-1),
        KeyCode::PageDown => app.move_sel(10),
        KeyCode::PageUp => app.move_sel(-10),
        KeyCode::Tab => app.toggle_focus(),
        KeyCode::Enter | KeyCode::Char(' ') => {
            if app.focus == Focus::Sessions {
                app.toggle_focus();
            } else {
                app.toggle_collapse();
            }
        }
        KeyCode::Char('f') => app.toggle_follow(),
        KeyCode::Char('r') => app.reload(),
        KeyCode::Char('J') => app.detail_scroll = app.detail_scroll.saturating_add(3),
        KeyCode::Char('K') => app.detail_scroll = app.detail_scroll.saturating_sub(3),
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use agentarena_core::session::{Entry, Role, Session};
    use std::path::PathBuf;

    fn entry(id: &str, parent: Option<&str>, role: Role) -> Entry {
        Entry {
            id: id.to_string(),
            parent: parent.map(str::to_string),
            ts: 0,
            msg_ts: None,
            role,
            entry_type: "message".to_string(),
            duration_ms: None,
            tool: None,
            is_error: false,
            model: None,
            stop: None,
            tokens: None,
            cost: None,
            preview: "x".to_string(),
            detail: "x".to_string(),
            thinking: Vec::new(),
            tool_calls: Vec::new(),
            images: 0,
            text_blocks: 1,
        }
    }

    fn session_of(entries: Vec<Entry>) -> Session {
        let mut session = Session::empty(PathBuf::from("/tmp/x.jsonl"));
        for (i, e) in entries.iter().enumerate() {
            session.by_id.insert(e.id.clone(), i);
        }
        session.entries = entries;
        session
    }

    #[test]
    fn chain_depth_measures_the_ladder_the_projection_removes() {
        let s = session_of(vec![
            entry("a", None, Role::User),
            entry("b", Some("a"), Role::Assistant),
            entry("c", Some("b"), Role::Assistant),
        ]);
        assert_eq!(chain_depth(&s), 2);
    }

    #[test]
    fn chain_depth_survives_a_cycle() {
        // Two entries pointing at each other must not recurse forever.
        let s = session_of(vec![
            entry("a", Some("b"), Role::User),
            entry("b", Some("a"), Role::Assistant),
        ]);
        assert!(chain_depth(&s) <= 2);
    }

    #[test]
    fn flag_reads_the_value_next_to_the_name() {
        let args: Vec<String> = ["--port", "8080", "--root", "/tmp"]
            .iter()
            .map(|s| s.to_string())
            .collect();
        assert_eq!(flag(&args, "--port").as_deref(), Some("8080"));
        assert_eq!(flag(&args, "--root").as_deref(), Some("/tmp"));
        assert_eq!(flag(&args, "--nope"), None);
    }

    #[test]
    fn check_mode_reports_turns_where_the_ladder_was() {
        // Two prompts, each followed by an assistant step: the projection must
        // report 2 turns and a chain deeper than the row depth ever goes.
        let s = session_of(vec![
            {
                let mut e = entry("u1", None, Role::User);
                e.preview = "first".to_string();
                e
            },
            entry("a1", Some("u1"), Role::Assistant),
            {
                let mut e = entry("u2", Some("a1"), Role::User);
                e.preview = "second".to_string();
                e
            },
            entry("a2", Some("u2"), Role::Assistant),
        ]);
        let rows = resolve::project(&s, &std::collections::HashSet::new());
        assert_eq!(resolve::totals(&rows).turns, 2);
        assert!(rows.iter().all(|r| r.depth <= 2));
        assert_eq!(chain_depth(&s), 3);
    }
}
