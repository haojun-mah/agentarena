//! App state and the terminal view.
//!
//! Kept as one small module on purpose: the PoC's job is to answer "does the
//! native version feel live?", not to be a framework. The shape here is the
//! shape a real app would keep — `App` owns the store, the display tree is
//! derived on demand, and rendering is a pure function of state.
//!
//! DESIGN FINDING (the one thing this PoC changed after seeing real data):
//! pi writes `parentId` on every entry, so a 1:1 parent->child mapping gives a
//! *ladder* — every entry has exactly one child, and a 1,200-entry session draws
//! 1,200 levels of indentation. Faithful, and unreadable. The hierarchy a human
//! actually watches is (turn, step): a user prompt opens a turn, and the
//! assistant/tool exchanges inside it are its steps. So the display tree is
//! re-projected into turns, while real parentage is preserved as a `↳` marker on
//! the rows where `parentId` departs from the previous entry — which is exactly
//! where the conversation branched.

use std::collections::HashSet;
use std::path::PathBuf;
use std::time::Duration;

use ratatui::layout::{Constraint, Direction, Layout, Rect};
use ratatui::style::{Color, Modifier, Style};
use ratatui::text::{Line, Span, Text};
use ratatui::widgets::{Block, Borders, List, ListItem, ListState, Paragraph, Wrap};
use ratatui::Frame;

use crate::orca::EnvAgent;
use crate::session::{clip, Entry, Role, Session, Store};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Focus {
    Sessions,
    Tree,
}

/// One visible line of the agent's instruction tree.
#[derive(Debug, Clone)]
pub struct Row {
    pub entry: usize,
    /// 0 = turn header (user), 1 = step in a turn, 2 = tool result.
    pub depth: u8,
    /// `parentId` is not the previous entry: the conversation branched here.
    pub branch: bool,
    /// Ordinal of the turn this row belongs to, shown on turn headers.
    pub turn: usize,
}

pub struct App {
    pub store: Store,
    pub focus: Focus,
    pub session_sel: usize,
    pub tree_sel: usize,
    pub tree_offset: usize,
    pub detail_scroll: u16,
    pub collapsed: HashSet<String>,
    pub follow: bool,
    pub status: String,
    pub scans: u32,
    pub events: u32,
    pub quit: bool,
    /// Orca's roster of dispatched workers, refreshed on its own thread. Empty
    /// when Orca is not installed, which is the point: the pi-session view must
    /// not depend on it.
    pub env_agents: Vec<EnvAgent>,
    pub env_updated: Option<u32>,
    /// False when the pi-session view is the only source available.
    pub poll_orca: bool,
}

impl App {
    pub fn new(root: PathBuf) -> Self {
        let mut app = App {
            store: Store::new(root),
            focus: Focus::Sessions,
            session_sel: 0,
            tree_sel: 0,
            tree_offset: 0,
            detail_scroll: 0,
            collapsed: HashSet::new(),
            follow: true,
            status: String::new(),
            scans: 0,
            events: 0,
            quit: false,
            env_agents: Vec::new(),
            env_updated: None,
            poll_orca: std::env::var("AGENTARENA_NO_ORCA").is_err(),
        };
        app.reload();
        app
    }

    pub fn reload(&mut self) {
        self.store.scan();
        if self.session_sel >= self.store.sessions.len() {
            self.session_sel = self.store.sessions.len().saturating_sub(1);
        }
        self.clamp_tree();
    }

    pub fn selected_session(&self) -> Option<&Session> {
        self.store.sessions.get(self.session_sel)
    }

    /// Turn/step projection, rebuilt per frame.
    #[allow(dead_code)]
    pub fn tree_rows(&self) -> Vec<Row> {
        match self.selected_session() {
            Some(session) => project(session, &self.collapsed),
            None => Vec::new(),
        }
    }

    /// Turn headers that are folded hide their steps.
    pub fn visible_rows(&self) -> Vec<Row> {
        let Some(session) = self.selected_session() else {
            return Vec::new();
        };
        visible(project(session, &self.collapsed), session, &self.collapsed)
    }

    fn clamp_tree(&mut self) {
        let rows = self.visible_rows().len();
        if rows == 0 {
            self.tree_sel = 0;
        } else if self.tree_sel >= rows {
            self.tree_sel = rows - 1;
        }
    }

    pub fn selected_entry(&self) -> Option<&Entry> {
        let session = self.selected_session()?;
        let rows = self.visible_rows();
        let row = rows.get(self.tree_sel)?;
        session.entries.get(row.entry)
    }

    // ---- input -------------------------------------------------------------

    pub fn move_sel(&mut self, delta: i64) {
        match self.focus {
            Focus::Sessions => {
                let n = self.store.sessions.len();
                if n == 0 {
                    return;
                }
                let next = (self.session_sel as i64 + delta).clamp(0, n as i64 - 1);
                if next as usize != self.session_sel {
                    self.session_sel = next as usize;
                    self.tree_sel = 0;
                    self.tree_offset = 0;
                    self.clamp_tree();
                }
            }
            Focus::Tree => {
                let n = self.visible_rows().len();
                if n == 0 {
                    return;
                }
                let next = (self.tree_sel as i64 + delta).clamp(0, n as i64 - 1);
                self.tree_sel = next as usize;
            }
        }
    }

    pub fn toggle_focus(&mut self) {
        self.focus = match self.focus {
            Focus::Sessions => Focus::Tree,
            Focus::Tree => Focus::Sessions,
        };
    }

    pub fn toggle_collapse(&mut self) {
        let Some(entry) = self.selected_entry().map(|e| e.id.clone()) else {
            return;
        };
        if !self.collapsed.remove(&entry) {
            self.collapsed.insert(entry);
        }
        self.clamp_tree();
    }

    pub fn toggle_follow(&mut self) {
        self.follow = !self.follow;
    }
}

/// Project a session into (turn, step) rows.
///
/// This is the whole reason the PoC exists: pi's own parentage is a chain, and
/// a chain of 1,200 entries is unreadable. A turn is the unit a human watches.
pub fn project(session: &Session, collapsed: &HashSet<String>) -> Vec<Row> {
    let mut rows = Vec::new();
    let mut turn = 0usize;
    let mut prev: Option<&str> = None;
    for (i, entry) in session.entries.iter().enumerate() {
        let branch = match (entry.parent.as_deref(), prev) {
            (None, None) => false,
            (Some(p), Some(q)) => p != q,
            _ => true,
        };
        let depth = match entry.role {
            Role::User => {
                turn += 1;
                let row = Row { entry: i, depth: 0, branch: false, turn };
                rows.push(row);
                prev = Some(entry.id.as_str());
                let _ = collapsed;
                continue;
            }
            Role::Assistant | Role::System | Role::Other => 1,
            Role::ToolResult => 2,
        };
        rows.push(Row { entry: i, depth, branch, turn });
        prev = Some(entry.id.as_str());
    }
    rows
}

/// Drop the steps of a folded turn.
pub fn visible(rows: Vec<Row>, session: &Session, collapsed: &HashSet<String>) -> Vec<Row> {
    let mut out: Vec<Row> = Vec::new();
    let mut hidden_turn: Option<usize> = None;
    for row in rows {
        if row.depth == 0 {
            hidden_turn = if collapsed.contains(&session.entries[row.entry].id) {
                Some(row.turn)
            } else {
                None
            };
            out.push(row);
            continue;
        }
        if hidden_turn == Some(row.turn) {
            continue;
        }
        out.push(row);
    }
    out
}

// ---- rendering -------------------------------------------------------------

const LIVE: Color = Color::Rgb(126, 226, 178);
const DIM: Color = Color::Rgb(110, 118, 129);
const USER: Color = Color::Rgb(120, 180, 255);
const ASSISTANT: Color = Color::Rgb(214, 208, 255);
const TOOL: Color = Color::Rgb(240, 196, 120);
const ERR: Color = Color::Rgb(240, 120, 120);
const META: Color = Color::Rgb(150, 150, 168);
const SEL: Color = Color::Rgb(38, 38, 52);

fn role_color(role: Role) -> Color {
    match role {
        Role::User => USER,
        Role::Assistant => ASSISTANT,
        Role::ToolResult => TOOL,
        Role::System => META,
        _ => META,
    }
}

fn role_glyph(entry: &Entry, collapsed: bool) -> &'static str {
    if entry.is_error {
        return "✗";
    }
    match entry.role {
        Role::User => {
            if collapsed {
                "▸"
            } else {
                "▾"
            }
        }
        Role::Assistant => {
            if !entry.tool_calls.is_empty() {
                "⚙"
            } else if !entry.thinking.is_empty() {
                "✧"
            } else {
                "◇"
            }
        }
        Role::ToolResult => "└",
        Role::System => "≡",
        _ => "·",
    }
}

fn live_dot(session: &Session) -> (&'static str, Color) {
    if session.is_live() {
        ("●", LIVE)
    } else {
        ("○", DIM)
    }
}

pub fn draw(f: &mut Frame, app: &mut App) {
    let rows = Layout::default()
        .direction(Direction::Vertical)
        .constraints([
            Constraint::Length(1),
            Constraint::Min(3),
            Constraint::Length(1),
        ])
        .split(f.area());

    draw_header(f, app, rows[0]);

    // Narrow terminals drop the detail pane instead of squeezing every pane
    // into unreadable slivers. This is the one thing a TUI does better than a
    // browser: it degrades to the columns you actually need.
    let wide = f.area().width >= 120;
    let cols = Layout::default()
        .direction(Direction::Horizontal)
        .constraints(if wide {
            vec![
                Constraint::Length(34),
                Constraint::Min(28),
                Constraint::Length(46),
            ]
        } else {
            vec![Constraint::Length(30), Constraint::Min(20)]
        })
        .split(rows[1]);

    draw_sessions(f, app, cols[0]);
    draw_tree(f, app, cols[1]);
    if cols.len() > 2 {
        draw_detail(f, app, cols[2]);
    }
    draw_footer(f, app, rows[2]);
}

fn draw_header(f: &mut Frame, app: &App, area: Rect) {
    let totals = app.store.totals();
    let mut spans = vec![
        Span::styled(" agentarena", Style::default().fg(LIVE).add_modifier(Modifier::BOLD)),
        Span::styled(" native poc ", Style::default().fg(DIM)),
    ];
    if !app.status.is_empty() {
        spans.push(Span::styled(format!(" {} ", app.status), Style::default().fg(ERR)));
    }
    let right = format!(
        "{} agents · {} live · {} tok · ${:.2} · {} tools · {} err ",
        app.store.sessions.len(),
        app.store.live_count(),
        human_tokens(totals.input + totals.output),
        totals.cost,
        totals.tool_calls,
        totals.errors
    );
    let used: usize = spans.iter().map(|s| s.content.chars().count()).sum();
    if area.width as usize > right.chars().count() + used {
        spans.push(Span::styled(
            " ".repeat(area.width as usize - right.chars().count() - used),
            Style::default(),
        ));
    }
    spans.push(Span::styled(right, Style::default().fg(DIM)));
    f.render_widget(Paragraph::new(Line::from(spans)), area);
}

fn draw_sessions(f: &mut Frame, app: &mut App, area: Rect) {
    let focused = app.focus == Focus::Sessions;
    let accent = if focused { LIVE } else { DIM };
    let block = Block::default()
        .borders(Borders::ALL)
        .border_style(Style::default().fg(accent))
        .title(Span::styled(" agents ", Style::default().fg(accent)));
    let inner = block.inner(area);
    f.render_widget(block, area);

    let mut items: Vec<ListItem> = Vec::new();
    for (i, s) in app.store.sessions.iter().enumerate() {
        let (dot, dot_color) = live_dot(s);
        let live = s.is_live();
        let tokens = s.totals.input + s.totals.output;
        let mut line1 = vec![
            Span::styled(format!("{} ", dot), Style::default().fg(dot_color)),
            Span::styled(
                format!("{:<15}", clip(&s.project(), 15)),
                Style::default().fg(if live { Color::White } else { DIM }),
            ),
            Span::styled(
                format!("{:<10}", s.activity()),
                Style::default().fg(if live { TOOL } else { META }),
            ),
            Span::styled(format!("{:>6}", human_tokens(tokens)), Style::default().fg(DIM)),
        ];
        if i == app.session_sel {
            for span in line1.iter_mut() {
                span.style = span.style.bg(SEL).add_modifier(Modifier::BOLD);
            }
        }
        let line2 = Line::from(vec![
            Span::styled(format!("  {} ", s.short_id()), Style::default().fg(META)),
            Span::styled(
                format!("{} entries · {}", s.entries.len(), human_age(s.age())),
                Style::default().fg(DIM),
            ),
        ]);
        items.push(ListItem::new(vec![Line::from(line1), line2]));
    }
    if items.is_empty() {
        items.push(ListItem::new(Line::from(Span::styled(
            " waiting for a session…",
            Style::default().fg(DIM),
        ))));
    }

    // Orca's roster is pinned to the bottom of the pane rather than appended to
    // the session list. Appended, 33 sessions push exactly the agents the owner
    // most wants to see below the fold — these are the ones that exist as
    // processes but may have no session file yet, or never will.
    let roster_h = if app.env_agents.is_empty() {
        0
    } else {
        const MAX_ROSTER: u16 = 6;
        let live = app.env_agents.iter().filter(|a| a.is_live()).count() as u16;
        (live + 2).clamp(3, MAX_ROSTER)
    };
    let (session_area, roster_area) = if roster_h > 0 {
        let split = Layout::default()
            .direction(Direction::Vertical)
            .constraints([Constraint::Min(3), Constraint::Length(roster_h)])
            .split(inner);
        (split[0], split[1])
    } else {
        (inner, Rect { height: 0, ..inner })
    };
    let mut state = ListState::default();
    state.select(Some(app.session_sel.min(app.store.sessions.len().saturating_sub(1))));
    f.render_stateful_widget(List::new(items), session_area, &mut state);
    if roster_h > 0 {
        draw_roster(f, app, roster_area);
    }
}

/// The Orca roster: which agents are dispatched right now, and where.
fn draw_roster(f: &mut Frame, app: &App, area: Rect) {
    let mut lines: Vec<Line> = Vec::new();
    let live: Vec<_> = app.env_agents.iter().filter(|a| a.is_live()).collect();
    lines.push(Line::from(vec![
        Span::styled(" dispatched ", Style::default().fg(LIVE).add_modifier(Modifier::BOLD)),
        Span::styled(
            format!("{} live · {} known ", live.len(), app.env_agents.len()),
            Style::default().fg(DIM),
        ),
    ]));
    for a in live.iter().take(area.height.saturating_sub(2) as usize) {
        lines.push(Line::from(vec![
            Span::styled("● ", Style::default().fg(LIVE)),
            Span::styled(
                format!("{:<12} ", clip(&a.short_agent(), 12)),
                Style::default().fg(Color::White),
            ),
            Span::styled(
                format!("{:<7} ", clip(&a.state, 7)),
                Style::default().fg(TOOL),
            ),
            Span::styled(clip(&a.workspace_label(), 24), Style::default().fg(META)),
        ]));
    }
    if lines.len() == 1 {
        lines.push(Line::from(Span::styled(
            "  no live workers",
            Style::default().fg(DIM),
        )));
    }
    f.render_widget(Paragraph::new(Text::from(lines)), area);
}

fn draw_tree(f: &mut Frame, app: &mut App, area: Rect) {
    let focused = app.focus == Focus::Tree;
    let accent = if focused { LIVE } else { DIM };
    let (title, activity) = match app.selected_session() {
        Some(s) => (
            format!(" tree · {} · {} entries ", s.project(), s.entries.len()),
            s.activity(),
        ),
        None => (" tree ".to_string(), "—"),
    };
    let block = Block::default()
        .borders(Borders::ALL)
        .border_style(Style::default().fg(accent))
        .title(Span::styled(title, Style::default().fg(accent)));
    let inner = block.inner(area);
    f.render_widget(block, area);

    let rows = app.visible_rows();
    if rows.is_empty() {
        f.render_widget(
            Paragraph::new(Span::styled(
                " pick an agent on the left · ↑↓ move, tab switch pane",
                Style::default().fg(DIM),
            )),
            inner,
        );
        return;
    }

    // Keep the cursor in view, in rows not pixels.
    let height = inner.height as usize;
    if height > 0 {
        if app.tree_sel < app.tree_offset {
            app.tree_offset = app.tree_sel;
        } else if app.tree_sel >= app.tree_offset + height {
            app.tree_offset = app.tree_sel + 1 - height;
        }
        if app.tree_sel + 1 < app.tree_offset + height && app.tree_offset > 0 {
            // Scrolled back up past the fold: keep the offset sane.
            let max_off = rows.len().saturating_sub(height);
            if app.tree_offset > max_off {
                app.tree_offset = max_off;
            }
        }
    }

    let width = inner.width as usize;
    let mut items: Vec<ListItem> = Vec::new();
    let Some(session) = app.selected_session() else {
        return;
    };
    for (row_i, row) in rows.iter().enumerate().skip(app.tree_offset).take(height) {
        let entry = &session.entries[row.entry];
        let folded = app.collapsed.contains(&entry.id);
        let indent = match row.depth {
            0 => String::new(),
            1 => "  ".to_string(),
            _ => "    ".to_string(),
        };
        let glyph = role_glyph(entry, folded);
        let branch = if row.branch { "↳" } else { " " };
        let dur = entry
            .span_ms()
            .map(|d| format!("{:>6}", human_ms(d)))
            .unwrap_or_else(|| "      ".to_string());
        let tag = if row.depth == 0 {
            let steps = rows.iter().filter(|r| r.turn == row.turn && r.depth > 0).count();
            format!("turn {} · {} steps — {}", row.turn, steps, entry.preview)
        } else {
            match entry.role {
                Role::Assistant => entry
                    .tool_calls
                    .first()
                    .map(|c| format!("→ {} {}", c.name, c.args))
                    .unwrap_or_else(|| entry.preview.clone()),
                Role::ToolResult => entry
                    .tool
                    .clone()
                    .map(|t| format!("{} result · {}", t, entry.preview))
                    .unwrap_or_else(|| entry.preview.clone()),
                Role::User => entry.preview.clone(),
                _ => entry.preview.clone(),
            }
        };
        let used = indent.chars().count() + 2 + 2 + dur.chars().count();
        let text_w = width.saturating_sub(used + 1);
        let mut spans = vec![
            Span::styled(
                format!("{}{}{} ", indent, branch, glyph),
                Style::default().fg(if row.depth == 0 { USER } else { role_color(entry.role) }),
            ),
        ];
        if text_w > 6 {
            spans.push(Span::styled(
                format!("{:<w$}", clip(&tag, text_w), w = text_w),
                Style::default().fg(if entry.is_error {
                    ERR
                } else if row.depth == 0 {
                    USER
                } else {
                    DIM
                }),
            ));
        }
        spans.push(Span::styled(dur, Style::default().fg(META)));
        let mut line = Line::from(spans);
        if row_i == app.tree_sel {
            for s in line.spans.iter_mut() {
                s.style = s.style.bg(SEL).add_modifier(Modifier::BOLD);
            }
        }
        items.push(ListItem::new(line));
    }
    let _ = activity;
    f.render_widget(List::new(items), inner);
}

fn draw_detail(f: &mut Frame, app: &App, area: Rect) {
    let block = Block::default()
        .borders(Borders::ALL)
        .border_style(Style::default().fg(DIM))
        .title(Span::styled(" step ", Style::default().fg(DIM)));
    let inner = block.inner(area);
    f.render_widget(block, area);

    let Some(entry) = app.selected_entry() else {
        f.render_widget(Paragraph::new(Span::styled("—", Style::default().fg(DIM))), inner);
        return;
    };
    let mut lines: Vec<Line> = Vec::new();
    lines.push(Line::from(vec![
        Span::styled(
            format!("{:?} ", entry.role).to_lowercase(),
            Style::default().fg(role_color(entry.role)).add_modifier(Modifier::BOLD),
        ),
        Span::styled(entry.entry_type.clone(), Style::default().fg(META)),
    ]));
    let mut meta: Vec<String> = Vec::new();
    if let Some(d) = entry.span_ms() {
        meta.push(human_ms(d));
    }
    if let Some(m) = &entry.model {
        meta.push(clip(m, 26));
    }
    if let Some(t) = entry.tokens {
        meta.push(format!("{} tok", human_tokens(t)));
    }
    if let Some(c) = entry.cost {
        if c > 0.0 {
            meta.push(format!("${:.4}", c));
        }
    }
    if let Some(t) = &entry.tool {
        meta.push(t.clone());
    }
    if entry.images > 0 {
        meta.push(format!("{} img", entry.images));
    }
    if !meta.is_empty() {
        lines.push(Line::from(Span::styled(meta.join(" · "), Style::default().fg(DIM))));
    }
    lines.push(Line::from(""));

    for call in &entry.tool_calls {
        lines.push(Line::from(vec![
            Span::styled(format!("⚙ {} ", call.name), Style::default().fg(TOOL)),
            Span::styled(call.args.clone(), Style::default().fg(META)),
        ]));
    }
    for thought in &entry.thinking {
        lines.push(Line::from(Span::styled(
            format!("thinking: {}", clip(thought, 240)),
            Style::default().fg(META).add_modifier(Modifier::ITALIC),
        )));
    }
    if !entry.thinking.is_empty() || !entry.tool_calls.is_empty() {
        lines.push(Line::from(""));
    }
    let body = if entry.detail.is_empty() {
        entry.preview.clone()
    } else {
        entry.detail.clone()
    };
    for raw in body.lines().take(300) {
        lines.push(Line::from(Span::styled(
            clip(raw, inner.width as usize * 2),
            Style::default().fg(Color::Gray),
        )));
    }

    f.render_widget(
        Paragraph::new(Text::from(lines))
            .wrap(Wrap { trim: false })
            .scroll((app.detail_scroll, 0)),
        inner,
    );
}

fn draw_footer(f: &mut Frame, app: &App, area: Rect) {
    let follow = if app.follow { "follow" } else { "paused" };
    let orca = if app.poll_orca {
        format!("orca {} dispatched", app.env_agents.len())
    } else {
        "orca off".to_string()
    };
    let text = format!(
        " ↑↓ move · tab pane · ⏎ fold · f {} · r rescan · q quit    [{} scans · {} fs events · {}]",
        follow, app.scans, app.events, orca
    );
    f.render_widget(
        Paragraph::new(Span::styled(text, Style::default().fg(DIM))),
        area,
    );
}

// ---- formatting ------------------------------------------------------------

pub fn human_ms(ms: i64) -> String {
    if ms < 0 {
        return "—".to_string();
    }
    if ms < 1000 {
        format!("{}ms", ms)
    } else if ms < 60_000 {
        format!("{:.1}s", ms as f64 / 1000.0)
    } else if ms < 3_600_000 {
        format!("{}m{:02}s", ms / 60_000, (ms % 60_000) / 1000)
    } else {
        format!("{:.1}h", ms as f64 / 3_600_000.0)
    }
}

pub fn human_age(d: Duration) -> String {
    let s = d.as_secs();
    if s < 60 {
        format!("{}s", s)
    } else if s < 3600 {
        format!("{}m", s / 60)
    } else if s < 86_400 {
        format!("{}h", s / 3600)
    } else {
        format!("{}d", s / 86_400)
    }
}

pub fn human_tokens(n: u64) -> String {
    if n >= 1_000_000 {
        format!("{:.1}M", n as f64 / 1_000_000.0)
    } else if n >= 1_000 {
        format!("{:.0}k", n as f64 / 1_000.0)
    } else {
        n.to_string()
    }
}
