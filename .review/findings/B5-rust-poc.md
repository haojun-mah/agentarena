# B5 — rust-poc/ (PR #2): code + numeric-claims audit

Reviewed at HEAD `ee361b2` (detached, base `main`), worktree
`/home/haojunsecondbrain/orca/workspaces/agentarena/review-pr2`. Read-only: nothing in the repo was
modified (`git status` in `rust-poc/` is clean at the paths this review touched; the 5 modified files
shown by `git status` are another process's `cargo fmt`, semantically identical — verified with
`git diff -w`). All builds/tests ran on a byte-identical copy at `~/.cache/b5head` because `/tmp` is a
3.8 GB tmpfs already 80 % full. Probe harnesses live only in `/tmp/b5/`. Line numbers below are HEAD
line numbers; `session.rs` shifted +7 and `ui.rs` +10 under the fmt pass, other files are unchanged.

Line-number note: all `file:line` below refer to `/tmp/b5/head/rust-poc/src/*.rs` = `git show
ee361b2:rust-poc/src/*.rs`.

---

## CLAIMS CHECKED

| # | claim (PR body / §Appendix) | measured | verdict |
|---|---|---|---|
| 1 | "8 tests pass — 6 integration + 2 unit" | 2 lib (orca) + 6 integration + 0 doc = **8**, all green | **TRUE** |
| 2 | release binary **1,695,664 B** | **1,698,696 B** `agentarena-poc` (ELF PIE, *not stripped*, dynamically linked to libc/libgcc_s) | **TRUE** (±0.2 %) |
| 3 | "from **6 crates**" | 6 direct deps, but **66 unique crates** in the normal dep tree | **MISLEADING** (see SHOULD-FIX 4) |
| 4 | cold scan **111–140 ms** over 33 sessions / 19 MB | **111–159 ms**, median ≈ 124 ms, on a loaded host; 145–150 ms with page cache dropped; `--check` reports 111.1–159.4 ms. **BUT** the store has **7,229 entries**, not 6,870 | **TRUE for time, FALSE for the entry count in the same sentence** |
| 5 | warm rescan **0.22 ms** | **0.13–0.27 ms** (median 0.155) | **TRUE** |
| 6 | first frame **152 ms** | **146–181 ms** (tmux spawn cold-parse-to-first-paint) | **TRUE** |
| 7 | new 3-record turn on screen **57–60 ms** | **36–54 ms** append→visible (5 runs: 36.3, 41.9, 42.5, 41.0, 53.5) | **TRUE** (conservative) |
| 8 | **40 MB RSS** | **38.3 MB** @33 sessions/19 MB; **110.8 MB** @48 sessions/54 MB (3.7 MB empty-root baseline) | **TRUE at 33 sessions, scales linearly and breaks "always-on monitor" at 48** |
| 9 | **2 threads** | **3** with Orca polling, **2** with `AGENTARENA_NO_ORCA=1` | **TRUE only with Orca off** (default is on) |
| 10 | **1 % of one core** | TUI self **0.7–0.8 %**; **plus 9–19 %** burned by the `orca` Node child it forks every 2 s | **FALSE by ~10–19×** for the default configuration |
| 11 | Node full re-parse **183–228 ms** | my Node 22 equivalent: **166–192 ms** cold, 0.08–0.11 ms stat-only | **PLAUSIBLE** (Rust ≈ 1.35× faster, not dramatic) |
| 12 | `orca … worker-list --json` **206 ms** | **230–440 ms wall / 209–270 ms CPU** | **PLAUSIBLE**
| 13 | "**6,870 entries**" / "33 sessions / 19 MB" | entries: **7,229** (7,262 lines incl. 33 headers); 33 files / **18.3 MiB** | **FALSE** (entry count off by 5 %) |
| 14 | "**386 of 3,240** assistant msgs carry 2–4 tool calls" (used to justify the projection) | **582 of 3,232** have ≥2 (576×2, 5×3, 1×4); 386 appears nowhere; 3,240 is not a count I can reproduce (3,232 assistant / 7,229 entries) | **FALSE** |
| 15 | "max fanout 1, branchingNodes 0, deepest chain 1,206" | max fanout **1**, branching **0**, deepest **1,208** in the 33-file subset | **TRUE modulo off-by-2** |
| 16 | TUI never reads `orchestration.db` | only `Command::new("orca")` → `orchestration worker-list --json`; `grep -rn 'orchestration.db\|sqlite' src/` hits a *comment only* (`orca.rs:11`) | **TRUE** |
| 17 | "`durationMs` is read, not derived" | read at `session.rs:318`, fallback derivation at `session.rs:67-73` | **TRUE with a caveat** (fallback can panic in debug, see MUST-FIX 1) |
| 18 | "the three awkward cases are the actual work, and tests cover each" | the tests cover **shrink-below-offset only**; 4 other rotation variants are unhandled | **OVERSTATED** (see MUST-FIX 2) |

---

## MUST-FIX

### 1. `span_ms()` panics on integer overflow — reachable from a single bad timestamp
`session.rs:67-73`
```rust
pub fn span_ms(&self) -> Option<i64> {
    self.duration_ms.or_else(|| {
        self.msg_ts.map(|m| self.ts - m)          // <- unguarded subtraction
            .filter(|d| *d >= 0 && *d < 86_400_000)
    })
}
```
`self.ts` is `unwrap_or_default()` (`session.rs:286`) → `0` for any unparsable `timestamp`; `msg_ts` is
whatever `message.timestamp` says (`session.rs:317`). A line with `"timestamp":"1970-01-01T00:00:00Z"`
and `"message":{"timestamp":-9223372036854775808}` gives `0 - i64::MIN`. **Verified panic**:
```
thread 'main' panicked at src/session.rs:70:26: attempt to subtract with overflow
```
Release builds wrap (no panic) and then emit a nonsense duration, but `cargo test`/debug builds and
anything built with `overflow-checks = true` abort. `.filter()` cannot save it: the multiply/overflow
happens before the filter runs. Fix: `self.ts.checked_sub(m)`. This is the only panic I could
actually trigger anywhere in the crate.

### 2. The incremental reader only handles *shrink-below-offset*; four real rotation variants corrupt the view
`session.rs:204-256` keys off `len` and `mtime` only. There is **no inode/dev check anywhere**
(`grep -rn 'ino()\|MetadataExt\|dev()' src/` → nothing).

Verified against the real `Session` type (probe in `/tmp/b5/probe/src/bin/rot.rs`):

| variant | handler | result |
|---|---|---|
| shrink below `offset` (`session.rs:215-218`) | ✔ `reset()` | correct — the one case the test covers (`tests/incremental.rs:125`) |
| rotate → **larger** file, old offset lands **mid-line** | ✘ none | silently drops the first 2 real entries and mints 1 `bad_lines`; new ids start at `v2` (`["u1","u2","v2-…"]`) |
| rotate → larger file, bytes at old offset are **not** `\n` | ✘ none | `bad=1`, tail becomes garbage ids |
| truncate + regrow past the old offset (same inode) | ✘ none | parses from the stale offset and **splices** the new file into the old one: `entries=["u1","u2","n2","n3",…]` — `n0`, `n1` lost, `u1`/`u2` ghost-retained |
| same-length rewrite in place (edit, sed -i, `cp` over) | ✘ none | `added=0`, memory keeps the **stale** entry (`in_memory=u1`, `on_disk=z9`) because `mtime` is refreshed and the length compare short-circuits at `session.rs:219` |

The claim "a file that shrank (rotation) must reset" is true; "rotation" as an event is **not**
handled. Fix: store `(dev, ino)` alongside `offset` and `reset()` on any change.

### 3. A non-UTF8 byte inside a JSON string silently *degrades*, it does not "continue the stream"
`session.rs:258-268` — `String::from_utf8_lossy(line)` runs **before** `serde_json::from_str`, so a
stray byte is replaced by U+FFFD and the line then parses *successfully* with mangled content.
Measured: `added=1 entries=1 bad=0 detail="\u{fffd}\u{fffd}\u{fffd}"`. `bad_lines` is not incremented —
so `badlines` under-reports and the "malformed line" case quietly changes the data instead of
rejecting it. (A correct line split on `\n` is also why this is safe today, but it is undocumented and
untested.)

---

## SHOULD-FIX

### 4. The `orca` poll thread costs 9–19 % of a core, not the "1 %" that is sold as the whole point
`orca.rs:76-82` (`thread::spawn` → `loop { poll_once(); sleep(2s) }`) and `orca.rs:126-141`
(`Command::new(bin).args(["orchestration","worker-list","--json"]).output()`).

`orca` is a Node launcher (`~/.orca/cli/bin/orca` → `exec node .../out/cli/index.js`), so every poll
forks a **fresh ~100 MB V8 process** that lives ~0.23 s. Clean A/B, PPID-matched, 24 s windows,
single viewer:

| config | TUI self | `worker-list` children | viewer total |
|---|---|---|---|
| `AGENTARENA_NO_ORCA=1` | 0.71 % | 0 procs | **0.71 %** |
| unset (default) | 0.71 % | **10 procs, 2100 ms CPU → 8.75 %** | **9.46 %** |

Across a 30 s sample: 27 distinct CLI processes, 5,650 ms aggregate CPU = **18.8 % of one core**.
Peak RSS per child 96–99 MB. The README/PR text says "a terminal process costing 40 MB and 1 % of a
core, not a node server" — the viewer **is** a node-server launcher. This is the single biggest
honesty gap in the report.

### 5. `AGENTARENA_NO_ORCA=0` also disables Orca
`ui.rs:88` — `poll_orca: std::env::var("AGENTARENA_NO_ORCA").is_err()`. Presence, not value, decides.
`AGENTARENA_NO_ORCA=0` → polling off. Affects scripting and any wrapper that sets the var to a falsy
string. Use `var(...).map_or(true, |v| v.is_empty() || v == "0")`.

### 6. `is_live()` uses a 5 s mtime window that the data itself contradicts
`session.rs:138-140` (`self.age() < Duration::from_secs(5)`). In the 33-session store **22.7 % of
recorded tool durations exceed 5 s, max 844 s** — an agent running a long bash call is reported
"not live" for minutes at a time, and `activity()` (`session.rs:145-159`) will say `"thinking"` while
the header says `0 live`. The README's own screenshot shows `4 live` of 33. Either derive liveness
from `stopReason`/`durationMs` or state the 5 s heuristic in the "known limits" list.

### 7. `--check` / `Store::scan` swallows every I/O error, including a nonexistent root
`session.rs:205-208`, `:224-227`, `:232-234`, `:590-593`, `:598-601` all `return 0` / `continue` on
error. Verified: `agentarena-poc --root /nonexistent --check` prints `sessions: 0, entries: 0` and
**exit 0**; `--root /etc/hostname` (a file, not a dir) likewise. A typo'd root is indistinguishable
from an empty store, and `run_tui` still enters the alternate screen.

### 8. Full store is already 111 MB RSS, so the "always-on" claim does not hold at 48 sessions
Measured 48 sessions / 54 MB → **110,760 kB VmRSS**; 33 sessions / 19 MB → 38,344 kB; empty root →
3,708 kB. Growth is ~2 MB per MB of JSONL because **every** entry keeps `detail` (clipped to 6,000
chars at `session.rs:475`), `preview`, `thinking` (2,000 chars each at `session.rs:450`) and tool args:
7.2 MB of resident text for a 19 MB store, 18 MB for the full one, `Entry` = **336 bytes**. The
report measures the small subset and does not extrapolate. Fix for the PoC: make `detail` lazy
(store the byte range, read on selection).

### 9. Orca JSON contract has **two** sources of truth, and neither is generated
`orca.rs:144-166` (`parse_workers`) and `orca.rs:180-195` (the test's hand-written fixture) duplicate
the field list `dispatchId / taskId / agent / state / liveness / workspace`. `orca.rs:168-174`
(`str_field`) defaults every missing field to `""`, so a renamed field renders as a blank row instead
of failing. Nothing in `packages/*/src` (`tree.ts`, `arena.ts`, `adapt.ts`) defines or imports this
shape — the TS side has no `workers` type at all. For a PoC that is acceptable; the report should not
call the contract "testable" without noting the fixture is the only spec.

### 10. Dead code and one silently dropped CLI signal
`ui.rs:66,87` + `main.rs:217` — `env_updated` is written and never read. `orca.rs:65-66` — `enabled`
and `error` are set once and never rendered: when `orca` is missing or returns 500, the roster pane
just vanishes with no message. `session.rs:404` and `ui.rs:107` carry `#[allow(dead_code)]`.

---

## NICE-TO-HAVE

- `orca.rs:100-124` — `which_orca()` shells out to `sh -c "command -v orca"` on the *poll thread* the
  first time and again per `OrcaFeed::start`; cache it.
- `session.rs:242-247` — the line splitter allocates `Vec<u8>` per line (`complete: Vec<Vec<u8>>`) and
  then copies again in `drain`; on a 954 KB single line (present in the real store) this is 3 copies.
- `session.rs:242` — a single line with no `\n` grows `pending` without bound; an 8 MiB partial line
  was buffered and completed correctly (verified), but nothing caps it.
- `ui.rs:505-517` — `tree_offset` is clamped only when scrolled *back up*; the `rows.len()` fold is
  recycled per frame but `visible_rows()` is called **3× per frame** (`ui.rs:124`, `:134`, `:492`).
  Cheap today (0.014 ms for 1,208 rows) but pointless.
- `main.rs:283-284` — `J`/`K` mutate `detail_scroll` with no reset on selection change, so the detail
  pane stays scrolled after moving to another entry.
- `main.rs:59` — `fn check(root: &PathBuf)` (clippy::ptr_arg) and `session.rs:583` `sort_by` →
  `sort_by_key` (clippy::unnecessary_sort_by) are the crate's only two clippy warnings.
- `session.rs:114-121` — `short_id()` collects a `Vec<char>` and reverses it twice to take the last 6
  chars; `chars().rev().take(6).collect::<String>().chars().rev()` or `&id[id.len().saturating_sub(6)..]`
  is free. (The README claims this line *was* a bug that the tests caught; the current form is still
  the awkward one.)
- `README.md` table claims `src/ui.rs | 728`, `src/main.rs | 287`, `tests/incremental.rs | 234` — the
  HEAD counts match exactly (639/203/728/287/10/234), so the table is accurate today but will drift
  with no check.

---

## PANIC SURFACE (item 2 of the brief)

`cargo clippy --all-targets` → **0 errors, 2 warnings** (`session.rs:583`, `main.rs:59`).

`.unwrap()` / `.expect()` / `panic!` / `unreachable!` / `todo!` in `src/` — **none**. Every other
`unwrap` is `unwrap_or`/`unwrap_or_else`/`unwrap_or_default`. The only `assert!`s are in
`#[cfg(test)] mod tests` (`orca.rs:189-201`).

Indexing (all bounded, all verified safe by construction):
`session.rs:242,245` (`self.pending[consumed..]` — `consumed` only advances to `line_end+1 ≤ len`);
`session.rs:255` (`entries.len() - start`, `start` captured before any push);
`session.rs:564` (`self.sessions[idx]` — `idx` from `position()` in the same fn);
`ui.rs:309,326,328,329,331,333` (`rows[i]`/`cols[i]` from a 3- and 2-constraint `Layout::split`,
guarded by `cols.len() > 2` for the third column);
`ui.rs:429` (`split[0]`,`split[1]` of a 2-constraint split);
`ui.rs:527` + `ui.rs:552` (`session.entries[row.entry]` — `row.entry` is the enumerate index in
`project()`, `ui.rs:197`);
`ui.rs:227` (`session.entries[row.entry]` inside `visible()`, same invariant);
`ui.rs:355-357` (`" ".repeat(area.width - right - used)`, guarded by the `if` on the same line).

Arithmetic that *can* overflow: `session.rs:70` (confirmed panic, MUST-FIX 1) and `ui.rs:510`
(`tree_sel + 1 - height`, safe because it is inside `tree_sel >= offset + height`).
`session.rs:564` `+= added as u32` truncates a `usize` but is display-only and never read
(`grep` shows `parsed_lines` has no consumer).

Runtime robustness spot-checks: 20,000 random binary lines + 8 adversarial JSON shapes
(`message` as a string, `durationMs` as a string, `usage.cost` as an array, `"type":12`, `[1,2,3]`,
`null`, `12345`, 200-deep nested arrays) → **no panic**, `bad=22,674`, `entries=12`.
TUI at `1x40`, `300x2`, `5x5`, `8x3`, and a live resize to `2x2` → no panic, no crash.

---

## PoC JUDGEMENT (item 6)

**Honest about what it does not do — mostly.** `README.md` has a real "Known limits (deliberate, for a
PoC)" section (no search/filter/export, detail pane is a summary line, per-session tree only, `--check`
always full-parses) and the `orca.rs:11` comment states the DB-vs-CLI trade-off explicitly. The
dishonest parts are all *numbers*: "1 % of one core" excludes the Node child it forks every 2 s (§4),
"6,870 entries" is 7,229, "386 of 3,240" is 582 of 3,232, and "rotation" is really "shrink below the
old offset" (§2). The 5 s liveness window is presented as fact but contradicts 22.7 % of the data.

**Single source of truth for the Orca JSON contract: no.** `parse_workers` and its test fixture are
two hand-maintained copies, the TS packages carry no matching type, and `str_field` turns a schema
change into a silent blank row. For a PoC this is fine; for the "port it" argument it is the one place
where the TS side is actually *ahead* (it has `zod`-style validation in `packages/pi-trace/src/adapt.ts`).

**40 MB / 1 % CPU: half plausible, half not.**
- 40 MB: **38.3 MB measured** at the reported 33 sessions — true. But it is ~2 MB per MB of JSONL and
  already **111 MB** at 48 sessions, so it does not support "always-on monitor" at real scale.
- 1 % of one core: **false in the default configuration** (9.5–19 % once the `orca` child is counted;
  0.7 % only with `AGENTARENA_NO_ORCA=1`).
- 2 threads: **false by default** (3 with polling, 2 without).

**Overall:** the incremental tail reader is the strongest part — the `offset + pending.len()`
invariant (`session.rs:214`) is correct, `pending.drain(..consumed)` (`:252`) is correct, and a partial
line at EOF, an 8 MiB line arriving in pieces, and interleaved mid-line writes all behave correctly
(verified). It is also the *only* part with real tests, and those tests stop exactly where the hard
cases start. Everything else in the PoC is aligned with the report's narrow purpose, except that the
report's performance table measures a configuration that the recommended way to run it does not use.

---

## Probe artifacts (all outside the repo)

- `/tmp/b5/head/rust-poc` — canonical HEAD source (`git archive`), used for every line number.
- `~/.cache/b5head` — clean build copy (target/ 635 MB).
- `~/.cache/b5store/--x--` — 33 real session files / 18.3 MiB, copied read-only from
  `~/.pi/agent/sessions`.
- `/tmp/b5/probe/` — `src/main.rs` (11 adversarial cases: rotation-larger, regrow, non-UTF8, 8 MiB
  line, interleave, same-length rewrite, deleted file, empty file, i64 overflow, fuzz, retention),
  `src/bin/rot.rs` (rotation matrix), `src/bin/reproj.rs` (`project`+`visible` cost), `src/bin/esize.rs`
  (`Entry`/`Row` sizes).
- `~/.cache/b5node/scan.mjs` — Node 22 equivalent discover+parse for the comparison row.
- Bench counts: 8 cold runs, 8 warm runs, 5 user/sys-timed runs, 5 append→on-screen runs, 2×24 s
  PPID-matched CPU A/B windows, 1×30 s `/proc` spawn census.
