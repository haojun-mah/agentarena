//! agentarena native proof of concept.
//!
//! One binary, no server, no browser: it watches `~/.pi/agent/sessions` and
//! draws every agent it finds as a live tree of instructions.
//!
//! Event loop shape that matters for the verdict:
//!   notify (FS events)  ─┐
//!   tick (250 ms)       ─┼→ rescan (stat + tail-parse) → redraw if dirty
//!   key (instant)       ─┘
//!
//! The watcher never parses anything and the tick never scans the whole tree:
//! both funnel into the same cheap `Store::scan`, which does a `read_dir` plus a
//! `metadata` per file and only reads bytes for files whose length changed.

use std::io;
use std::path::PathBuf;
use std::sync::mpsc::{channel, Receiver};
use std::time::{Duration, Instant};

use agentarena_poc::{orca, session, ui};

use crossterm::event::{self, Event, KeyCode, KeyEvent, KeyModifiers};
use crossterm::{execute, terminal};
use notify::{RecursiveMode, Watcher};
use ratatui::backend::CrosstermBackend;
use ratatui::Terminal;

use session::Store;
use ui::{App, Focus};

fn main() -> io::Result<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.iter().any(|a| a == "--help" || a == "-h") {
        println!(
            "agentarena-poc — live agent/instruction tree from pi sessions\n\n\
             usage: agentarena-poc [--root DIR] [--check]\n\n\
             --root DIR   sessions root (default $PI_SESSIONS_ROOT or ~/.pi/agent/sessions)\n\
             --check      parse everything once, print a summary, exit 0 (no TUI)\n\n\
             keys: ↑↓/jk move · tab switch pane · enter fold · f follow · r rescan · q quit"
        );
        return Ok(());
    }
    let root: PathBuf = args
        .iter()
        .position(|a| a == "--root")
        .and_then(|i| args.get(i + 1))
        .map(PathBuf::from)
        .unwrap_or_else(session::default_root);

    if args.iter().any(|a| a == "--check") {
        return check(&root);
    }

    run_tui(root)
}

/// Headless mode: the same parser and store, no terminal. Makes the PoC
/// testable in CI and around SSH/pipe constraints.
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
    println!("badlines:  {}", store.sessions.iter().map(|s| s.bad_lines).sum::<u32>());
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
            ui::human_age(s.age()),
            s.short_id()
        );
    }
    let biggest = store.sessions.iter().max_by_key(|s| s.entries.len());
    if let Some(s) = biggest {
        println!(
            "\ntree of {} ({} entries, {} bad lines), projected to turns:",
            s.project(),
            s.entries.len(),
            s.bad_lines
        );
        let rows = ui::project(s, &std::collections::HashSet::new());
        let turns = rows.iter().filter(|r| r.depth == 0).count();
        println!("  {} turns, {} steps", turns, rows.len() - turns);
        for row in rows.iter().take(28) {
            let e = &s.entries[row.entry];
            let tag = if row.depth == 0 {
                format!("turn {} ▸ {}", row.turn, session::clip(&e.preview, 64))
            } else {
                let arrow = if row.branch { "↳" } else { " " };
                match e.role {
                    session::Role::Assistant => format!(
                        "  {}{} {}",
                        arrow,
                        e.tool_calls
                            .first()
                            .map(|c| format!("→ {}", c.name))
                            .unwrap_or_else(|| "◇".to_string()),
                        session::clip(
                            &e.tool_calls
                                .first()
                                .map(|c| c.args.clone())
                                .unwrap_or_else(|| e.preview.clone()),
                            68
                        )
                    ),
                    session::Role::ToolResult => format!(
                        "  {}└ {} {}",
                        arrow,
                        e.tool.clone().unwrap_or_default(),
                        session::clip(&e.preview, 60)
                    ),
                    _ => format!("  {}{} {}", arrow, "·", session::clip(&e.preview, 64)),
                }
            };
            println!(
                "{:<84} {:>7}",
                tag,
                e.span_ms().map(ui::human_ms).unwrap_or_default()
            );
        }
        if rows.len() > 28 {
            println!("  … {} more rows", rows.len() - 28);
        }
    }
    Ok(())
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
                let live = roster.iter().filter(|a| a.is_live()).count();
                app.env_agents = roster;
                app.env_updated = Some(live as u32);
                dirty = true;
            }
        }

        // Stat pass either from a watcher hint or on the 250 ms heartbeat. The
        // heartbeat exists because notify can miss events (network FS, rotation).
        if got_event || last_scan.elapsed() >= Duration::from_millis(250) {
            last_scan = Instant::now();
            let before = app.store.sessions.iter().map(|s| (s.path.clone(), s.mtime)).collect::<Vec<_>>();
            app.reload();
            app.scans += 1;
            let after = app.store.sessions.iter().map(|s| (s.path.clone(), s.mtime)).collect::<Vec<_>>();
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

        // LOOP4 vs check: never block longer than the heartbeat.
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
