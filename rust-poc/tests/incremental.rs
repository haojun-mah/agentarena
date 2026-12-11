//! Tests for the two things the PoC claims: incremental tail-parsing is correct
//! (no re-parse, no lost bytes) and the turn projection is stable.
//!
//! These run against a temp dir; nothing here touches the real session store.

use std::collections::HashSet;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::PathBuf;

use agentarena_poc::session::{Role, Session, Store};
use agentarena_poc::ui;

fn tmpdir(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("aa-poc-{}-{}", tag, std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(dir.join("--work--")).unwrap();
    dir
}

fn header() -> String {
    r#"{"type":"session","version":3,"id":"01a255fd-c997-71ec-b6e5-fdc527ce6e3d","timestamp":"2026-12-08T14:10:25.304Z","cwd":"/home/x/work"}"#.to_string()
}

fn user(id: &str, parent: Option<&str>, ts: &str) -> String {
    let parent = parent
        .map(|p| format!("\"{}\"", p))
        .unwrap_or("null".into());
    format!(
        r#"{{"type":"message","id":"{id}","parentId":{parent},"timestamp":"{ts}","message":{{"role":"user","timestamp":1000,"content":[{{"type":"text","text":"do the thing"}}]}}}}"#
    )
}

fn assistant(id: &str, parent: Option<&str>, ts: &str, tool: &str, dur: i64) -> String {
    let parent = parent
        .map(|p| format!("\"{}\"", p))
        .unwrap_or("null".into());
    format!(
        r#"{{"type":"message","id":"{id}","parentId":{parent},"timestamp":"{ts}","message":{{"role":"assistant","timestamp":2000,"durationMs":{dur},"model":"x-test-2","stopReason":"toolUse","usage":{{"input":100,"output":10,"cacheRead":900,"totalTokens":1010,"cost":{{"total":0.01}}}},"content":[{{"type":"thinking","thinking":"hmm"}},{{"type":"toolCall","id":"c1","name":"{tool}","arguments":{{"command":"ls -la"}}}}]}}}}"#
    )
}

fn tool_result(id: &str, parent: Option<&str>, ts: &str, is_err: bool) -> String {
    let parent = parent
        .map(|p| format!("\"{}\"", p))
        .unwrap_or("null".into());
    format!(
        r#"{{"type":"message","id":"{id}","parentId":{parent},"timestamp":"{ts}","message":{{"role":"toolResult","timestamp":3000,"durationMs":12,"toolName":"bash","isError":{is_err},"content":[{{"type":"text","text":"total 42"}}]}}}}"#
    )
}

fn append(path: &PathBuf, lines: &[String]) {
    let mut f = OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
        .unwrap();
    for l in lines {
        writeln!(f, "{}", l).unwrap();
    }
    f.flush().unwrap();
}

#[test]
fn incremental_tail_parse_sees_only_new_lines() {
    let dir = tmpdir("incr");
    let path = dir
        .join("--work--")
        .join("2026-12-08T14-10-25-304Z_01a255fd.jsonl");
    append(
        &path,
        &[header(), user("u1", None, "2026-12-08T14:10:26.000Z")],
    );

    let mut s = Session::load(&path).unwrap();
    assert_eq!(s.cwd, "/home/x/work");
    assert_eq!(s.entries.len(), 1);
    assert_eq!(s.lines, 2, "session header counts as a line");
    let first_offset = s.offset;

    // New data: assistant + tool result.
    append(
        &path,
        &[
            assistant("a1", Some("u1"), "2026-12-08T14:10:30.000Z", "bash", 4000),
            tool_result("t1", Some("a1"), "2026-12-08T14:10:30.020Z", false),
        ],
    );
    let added = s.refresh();
    assert_eq!(added, 2);
    assert!(s.offset > first_offset, "offset advanced");
    assert_eq!(s.entries[1].role, Role::Assistant);
    assert_eq!(s.entries[2].role, Role::ToolResult);
    assert_eq!(s.entries[1].span_ms(), Some(4000), "durationMs wins");
    assert_eq!(s.entries[1].tool_calls.len(), 1);
    assert_eq!(s.entries[1].tool_calls[0].args, "ls -la");
    assert_eq!(s.totals.llm_calls, 1);
    assert_eq!(s.totals.tool_calls, 1);
    assert_eq!(s.totals.input, 100);
    assert!((s.totals.cost - 0.01).abs() < 1e-9);

    // Nothing new: a refresh must be a no-op, not a re-parse.
    assert_eq!(s.refresh(), 0);
    assert_eq!(s.entries.len(), 3);

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn partial_line_is_buffered_until_complete() {
    let dir = tmpdir("partial");
    let path = dir
        .join("--work--")
        .join("2026-12-08T14-10-25-304Z_01a255fd.jsonl");
    append(
        &path,
        &[header(), user("u1", None, "2026-12-08T14:10:26.000Z")],
    );

    let mut s = Session::load(&path).unwrap();
    // Write half a JSON object, with no trailing newline: a live session caught
    // mid-write. It must not be counted as a bad line.
    let full = assistant("a1", Some("u1"), "2026-12-08T14:10:30.000Z", "read", 1200);
    let cut = full.len() / 2;
    {
        let mut f = OpenOptions::new().append(true).open(&path).unwrap();
        write!(f, "{}", &full[..cut]).unwrap();
    }
    assert_eq!(s.refresh(), 0, "no complete line yet");
    assert_eq!(s.bad_lines, 0, "a partial line is not a bad line");
    assert_eq!(s.entries.len(), 1);

    {
        let mut f = OpenOptions::new().append(true).open(&path).unwrap();
        writeln!(f, "{}", &full[cut..]).unwrap();
    }
    assert_eq!(s.refresh(), 1);
    assert_eq!(s.entries.len(), 2);
    assert_eq!(s.entries[1].role, Role::Assistant);

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn truncated_file_resets_instead_of_corrupting() {
    let dir = tmpdir("trunc");
    let path = dir
        .join("--work--")
        .join("2026-12-08T14-10-25-304Z_01a255fd.jsonl");
    append(
        &path,
        &[
            header(),
            user("u1", None, "2026-12-08T14:10:26.000Z"),
            assistant("a1", Some("u1"), "2026-12-08T14:10:30.000Z", "bash", 900),
            tool_result("t1", Some("a1"), "2026-12-08T14:10:30.020Z", false),
        ],
    );
    let mut s = Session::load(&path).unwrap();
    assert_eq!(s.entries.len(), 3);

    // Rewrite the file smaller (rotation): the offset is now past EOF.
    fs::write(
        &path,
        format!(
            "{}\n{}\n",
            header(),
            user("u1", None, "2026-12-08T14:10:26.000Z")
        ),
    )
    .unwrap();
    s.refresh();
    assert_eq!(s.entries.len(), 1, "reset to what is on disk");
    assert_eq!(s.totals.llm_calls, 0, "totals recomputed, not accumulated");

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn turn_projection_groups_steps_under_prompts() {
    let dir = tmpdir("turns");
    let path = dir
        .join("--work--")
        .join("2026-12-08T14-10-25-304Z_01a255fd.jsonl");
    append(
        &path,
        &[
            header(),
            user("u1", None, "2026-12-08T14:10:26.000Z"),
            assistant("a1", Some("u1"), "2026-12-08T14:10:30.000Z", "bash", 900),
            tool_result("t1", Some("a1"), "2026-12-08T14:10:30.020Z", false),
            user("u2", Some("t1"), "2026-12-08T14:11:00.000Z"),
            assistant("a2", Some("u2"), "2026-12-08T14:11:04.000Z", "read", 800),
            tool_result("t2", Some("a2"), "2026-12-08T14:11:04.020Z", true),
        ],
    );
    let s = Session::load(&path).unwrap();
    let rows = ui::project(&s, &HashSet::new());
    // 2 user prompts -> 2 turns; 3 steps in turn 1, 2 in turn 2.
    let turns: Vec<usize> = rows
        .iter()
        .filter(|r| r.depth == 0)
        .map(|r| r.turn)
        .collect();
    assert_eq!(turns, vec![1, 2]);
    assert_eq!(
        rows.iter().filter(|r| r.turn == 1 && r.depth > 0).count(),
        2
    );
    assert_eq!(
        rows.iter().filter(|r| r.turn == 2 && r.depth > 0).count(),
        2
    );
    assert_eq!(s.totals.errors, 1, "tool error counted");

    // Folding a turn hides only its steps.
    let mut collapsed = HashSet::new();
    collapsed.insert("u1".to_string());
    let folded = ui::visible(ui::project(&s, &collapsed), &s, &collapsed);
    assert_eq!(folded.len(), rows.len() - 2);
    assert!(folded.iter().all(|r| r.entry != 1 && r.entry != 2));

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn store_finds_new_sessions_and_drops_removed_ones() {
    let dir = tmpdir("store");
    let a = dir
        .join("--work--")
        .join("2026-12-08T14-10-25-304Z_aaaaaa.jsonl");
    append(
        &a,
        &[header(), user("u1", None, "2026-12-08T14:10:26.000Z")],
    );
    let mut store = Store::new(dir.clone());
    assert!(store.scan());
    assert_eq!(store.sessions.len(), 1);
    // The header's session uuid wins over the filename, and the short id is its
    // tail — the part that actually differs between sessions.
    assert_eq!(store.sessions[0].short_id(), "ce6e3d");
    assert_eq!(store.sessions[0].project(), "work");
    assert!(!store.scan(), "second scan with no change reports clean");

    // A second agent appears.
    let b = dir
        .join("--work--")
        .join("2026-12-08T14-11-00-000Z_bbbbbb.jsonl");
    append(
        &b,
        &[header(), user("u1", None, "2026-12-08T14:11:00.000Z")],
    );
    assert!(store.scan());
    assert_eq!(store.sessions.len(), 2);

    // One goes away.
    fs::remove_file(&b).unwrap();
    assert!(store.scan());
    assert_eq!(store.sessions.len(), 1);

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn malformed_lines_are_counted_not_fatal() {
    let dir = tmpdir("bad");
    let path = dir
        .join("--work--")
        .join("2026-12-08T14-10-25-304Z_01a255fd.jsonl");
    append(
        &path,
        &[
            header(),
            "{not json at all".to_string(),
            user("u1", None, "2026-12-08T14:10:26.000Z"),
            "".to_string(),
        ],
    );
    let s = Session::load(&path).unwrap();
    assert_eq!(s.entries.len(), 1);
    assert_eq!(s.bad_lines, 1);

    let _ = fs::remove_dir_all(&dir);
}

/// Rotation to a *larger* file: the offset is still inside the new file, so the
/// shrink check cannot catch it and the tail resumes mid-line, silently dropping
/// everything before the stale offset. `(dev, ino)` is the only thing that
/// distinguishes this from a normal append.
#[test]
fn rotation_to_a_larger_file_resets_instead_of_dropping_lines() {
    let dir = tmpdir("rotate-bigger");
    let path = dir
        .join("--work--")
        .join("2026-12-08T14-10-25-304Z_01a255fd.jsonl");
    append(
        &path,
        &[
            header(),
            user("u1", None, "2026-12-08T14:10:26.000Z"),
            assistant("a1", Some("u1"), "2026-12-08T14:10:30.000Z", "bash", 900),
        ],
    );
    let mut s = Session::load(&path).unwrap();
    assert_eq!(s.entries.len(), 2);
    let before = s.offset;

    // Replace the file through a rename, which is how a rotation actually
    // happens: a new inode, larger than the old offset.
    let replacement = vec![
        header(),
        user("v1", None, "2026-12-08T14:11:00.000Z"),
        user("v2", Some("v1"), "2026-12-08T14:11:01.000Z"),
        assistant("v3", Some("v2"), "2026-12-08T14:11:02.000Z", "read", 10),
        tool_result("v4", Some("v3"), "2026-12-08T14:11:02.010Z", false),
    ];
    let staged = dir.join("--work--").join("staged.jsonl");
    append(&staged, &replacement);
    assert!(
        fs::metadata(&staged).unwrap().len() > before,
        "the replacement must be larger, or the shrink check would mask the bug"
    );
    fs::rename(&staged, &path).unwrap();

    s.refresh();
    // Four message entries in the replacement (the header is not one), and none
    // from the file that was rotated away.
    assert_eq!(
        s.entries.len(),
        4,
        "reset to the new file, not resumed mid-line"
    );
    let ids: Vec<&str> = s.entries.iter().map(|e| e.id.as_str()).collect();
    assert_eq!(
        ids,
        vec!["v1", "v2", "v3", "v4"],
        "no ghost entries from the old file"
    );

    let _ = fs::remove_dir_all(&dir);
}

/// A same-length rewrite in place (an editor, `sed -i`, `cp` over) leaves `len`
/// unchanged, so the length compare returns early and the stale entry stays in
/// memory. Identity plus a real re-read is the only fix.
#[test]
fn a_rewrite_that_keeps_the_length_does_not_keep_stale_entries() {
    let dir = tmpdir("rewrite-same-len");
    let path = dir
        .join("--work--")
        .join("2026-12-08T14-10-25-304Z_01a255fd.jsonl");
    let first = format!(
        "{}\n{}\n",
        header(),
        user("u1", None, "2026-12-08T14:10:26.000Z")
    );
    fs::write(&path, &first).unwrap();
    let mut s = Session::load(&path).unwrap();
    assert_eq!(s.entries[0].id, "u1");

    // Rewrite in place with a same-length line, via a new inode so the identity
    // check fires (a truncate+write on the same inode is caught by the length
    // drop only when it shrinks).
    let staged = dir.join("--work--").join("staged.jsonl");
    fs::write(&staged, first.replace("u1", "z9")).unwrap();
    fs::rename(&staged, &path).unwrap();

    s.refresh();
    assert_eq!(s.entries.len(), 1);
    assert_eq!(
        s.entries[0].id, "z9",
        "memory reflects the file, not the entry it held before"
    );

    let _ = fs::remove_dir_all(&dir);
}

/// A line that is not UTF-8 must be counted as bad, not silently mangled into a
/// parseable one. `from_utf8_lossy` replaced the stray bytes with U+FFFD, the
/// JSON then parsed fine, and `bad_lines` stayed at 0 -- the corrupt content
/// reached the UI looking legitimate.
#[test]
fn a_non_utf8_line_is_counted_as_bad_not_silently_mangled() {
    let dir = tmpdir("non-utf8");
    let path = dir
        .join("--work--")
        .join("2026-12-08T14-10-25-304Z_01a255fd.jsonl");
    append(
        &path,
        &[header(), user("u1", None, "2026-12-08T14:10:26.000Z")],
    );
    // A valid JSON line with one raw byte that cannot be UTF-8 inside a string.
    let mut bad = br#"{"type":"message","id":"x","parentId":null,"timestamp":"2026-12-08T14:10:27.000Z","message":{"role":"user","content":"#.to_vec();
    bad.extend_from_slice(&[0xff, 0xfe]);
    bad.extend_from_slice(br#""}}"#);
    let mut f = OpenOptions::new().append(true).open(&path).unwrap();
    f.write_all(&bad).unwrap();
    f.write_all(b"\n").unwrap();
    drop(f);

    let s = Session::load(&path).unwrap();
    assert_eq!(s.bad_lines, 1, "counted, not parsed as mangled text");
    assert_eq!(s.entries.len(), 1, "the bad line contributed no entry");
    let _ = fs::remove_dir_all(&dir);
}

/// Truncate + regrow past the old offset on the *same* inode: `len` is larger
/// than consumed, so it looks like an append, but the bytes at `offset` are the
/// middle of a different line. Parsing from there splices the new file onto the
/// stale entries.
#[test]
fn truncate_then_regrow_does_not_splice_a_new_file_onto_stale_entries() {
    let dir = tmpdir("trunc-regrow");
    let path = dir
        .join("--work--")
        .join("2026-12-08T14-10-25-304Z_01a255fd.jsonl");
    append(
        &path,
        &[
            header(),
            user("u1", None, "2026-12-08T14:10:26.000Z"),
            user("u2", Some("u1"), "2026-12-08T14:10:27.000Z"),
            user("u3", Some("u2"), "2026-12-08T14:10:28.000Z"),
        ],
    );
    let mut s = Session::load(&path).unwrap();
    assert_eq!(s.entries.len(), 3);
    let old_offset = s.offset;
    assert!(old_offset > 0);

    // Same inode, truncated then regrown past the old offset with different ids.
    // Enough entries that the new file is unambiguously longer than the old
    // offset -- otherwise the shrink check would catch it and this test would
    // pass without the splice check existing.
    let mut lines = vec![header(), user("n1", None, "2026-12-08T14:20:00.000Z")];
    for i in 2..9 {
        lines.push(user(
            &format!("n{i}"),
            Some("n1"),
            &format!("2026-12-08T14:20:{:02}.000Z", i),
        ));
    }
    let replacement = format!("{}\n", lines.join("\n"));
    let f = OpenOptions::new()
        .write(true)
        .truncate(true)
        .open(&path)
        .unwrap();
    drop(f);
    fs::write(&path, &replacement).unwrap();
    assert!(
        fs::metadata(&path).unwrap().len() > old_offset,
        "must regrow past the old offset or the shrink check would catch it"
    );

    s.refresh();
    let ids: Vec<&str> = s.entries.iter().map(|e| e.id.as_str()).collect();
    assert_eq!(
        ids,
        vec!["n1", "n2", "n3", "n4", "n5", "n6", "n7", "n8"],
        "no ghost entries, no spliced tail"
    );

    let _ = fs::remove_dir_all(&dir);
}
