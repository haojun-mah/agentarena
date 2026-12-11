# Adapter: Claude Code → AgentArena spans

This is the mapping behind `packages/claude-trace`, the second file-based adapter
after `packages/pi-trace`. It exists to test one claim from the architecture
section of the README — *anything that can emit spans can be visualised* — against
a harness whose session format nobody in this repo designed.

Everything below was verified against the 14 real transcripts in
`~/.claude/projects` on the machine this was written on (three project
directories, two of them with transcripts; ~1.2MB of JSONL; 249 assistant records,
141 user records: 24 prompts, 13 CLI plumbing records, 101 tool results, 3 interrupts). Where the doc states a count, it is
the count in those files, not an estimate from documentation.

---

## 1. Why Claude Code, and not Codex or Gemini

The task's order of preference was Codex CLI, then Gemini CLI, then Claude Code.
The order was not followed, for a reason that is entirely empirical:

| harness | what is on this machine | what the format gives |
| --- | --- | --- |
| **Codex CLI** (`~/.codex/sessions/*.jsonl`) | nothing — `~/.codex` does not exist | rollout files exist per the docs; **no sample to verify against** |
| **Gemini CLI** (`~/.gemini/tmp/<hash>/`) | nothing — `~/.gemini` does not exist | per-hash directories, format undocumented beyond "chats" |
| **Claude Code** (`~/.claude/projects/<dir>/*.jsonl`) | **14 transcripts, 2 populated projects** | one JSON object per line, stable field names, ids that line up |

Both of the first two would have meant writing an adapter from prose, against a
format I could not open, and then *claiming* it worked. That is exactly the failure
mode a mapping doc should prevent: an adapter that parses a happy-path example from
a README and silently drops everything real sessions contain.

Claude Code was chosen because it is the only one of the three with real samples
here, and because the samples are rich in the hard cases (interrupts, API errors,
rejected tool calls, resumed sessions) that separate a mapping that works from one
that only compiles. Rule for the next adapter: **pick the harness you can read
actual files from.** If Codex or Gemini appears on this machine, the same package
shape applies; `discover.ts` is the only part that would need rewriting.

---

## 2. The file format, as it actually is

```
~/.claude/projects/<encoded-cwd>/<sessionId>.jsonl
```

- `<encoded-cwd>` replaces `/` **and** `.` with `-`:
  `/home/me/code/demo` → `-home-me-code-demo`. Lossy in both directions, so it is
  a display label only; the `cwd` inside the records is the truth.
- One session per file, named by its session UUID. On this machine every file's
  name equals the `sessionId` on its records, and no two files share a session id.
- Append-only JSONL. The last line is routinely half-written while a session is
  live, so a reader must consume whole lines and hold the tail back.
- Two levels deep. `<sessionId>/` (subagent transcripts) and `memory/` sit beside
  the files, not in them; a naive recursive walk picks up another agent's records.

Record types present (counts across the 14 files):

| `type` | count | meaning |
| --- | --- | --- |
| `assistant` | 249 | **one content block per record** (see §3) |
| `user` | 141 | 37 plain-string (24 prompts + 13 CLI plumbing), 101 tool results, 3 interrupt notices |
| `last-prompt` | 44 | bookkeeping: newest prompt + leaf uuid |
| `file-history-snapshot` | 34 | bookkeeping: file checkpoint metadata |
| `mode` / `permission-mode` | 30 each | bookkeeping: UI mode changes |
| `attachment` | 27 | injected context (skill listing, task reminder, edit notice) |
| `ai-title` | 26 | the session's generated title |
| `queue-operation` | 24 | bookkeeping: prompt queue |
| `system` (`subtype:"turn_duration"`) | 12 | the harness's own turn timing |

Only four of those nine carry conversation.

---

## 3. The mapping

```
Trace                                      ← one transcript file
└─ agent      "session · <cwd basename>"   ← always one, the root
   └─ message "user"                       ← one per prompt  (kind: message, role: user)
      ├─ llm   "claude-sonnet-4-6"         ← one per assistant message (grouped by message.id)
      │  ├─ thinking "thinking"            ← zero-width, content only
      │  └─ tool "Bash"                    ← tool_use → tool_result
      └─ message "interrupt"               ← the CLI's "[Request interrupted…]" notice
```

### Trace → session

| agentarena | Claude Code | notes |
| --- | --- | --- |
| `trace.id` | `claude_<sessionId>` | stable, so republishing is an **upsert** |
| `trace.name` | `ai-title` record, else first prompt (120 chars), else `session · <cwd>` | the title is what the CLI shows in its own picker |
| `trace.cwd` | `cwd` on any record | not the directory name — that is lossy |
| `trace.model` | `message.model` of the first assistant record | excludes `<synthetic>` |
| `trace.startedAt` / `endedAt` | min/max record timestamp | `endedAt` recomputed from spans by the schema |
| `trace.source.harness` | `"claude-code"` | see §5 — the name survives the schema |
| root span `kind` | `agent` | the only span that is always present |

### Prompt → `message` turn

A prompt is a `type:"user"` record whose `message.content` is a **plain string**
and which is not CLI plumbing. The string test alone is not enough: of 37
string-content user records in the samples, **13 are the CLI talking to itself** —
`<command-name>/model</command-name>`, `<local-command-stdout>`, `<bash-input>`,
`<bash-stdout>`. So 37 is not the prompt count: **24 prompts + 13 plumbing.** The
three multi-turn samples in §6 hold 8, 4 and 1 real prompts, and the 11 one-shot
sessions hold one each — 24 in total, which is the check that the classifier is
right rather than merely plausible. A first version of this adapter took the
plumbing for prompts and invented user turns whose text was a shell command; they
are now notices carrying `attributes.plumbing: true`, and only a plain-string
record that does not start with a known plumbing element opens a turn. (Angle brackets inside a real prompt
are fine — the test is on exact element names at the start of the message.)

| agentarena | Claude Code |
| --- | --- |
| `span.id` | `stableId(traceId, "turn", promptId)` |
| `start` | record `timestamp` |
| `attributes.promptId` | `promptId` (present on 24/24 prompt records, and on each of the 13 plumbing records) |
| `attributes.promptSource` | `"typed"` or `"sdk"` |
| `attributes.permissionMode` | `"default"`, `"dontAsk"`, `"bypassPermissions"` |
| `content[0]` | the prompt text, truncated at 4000 chars |

`promptId` is the pivot of the whole mapping, and how a record gets one depends on
its type: **prompt records carry it (24/24), assistant records never do (0/249).** A
step's turn is found by walking `parentUuid` up to the nearest ancestor that has a
`promptId` — 249/249 resolved that way, median 2 hops, max 6, no dangling parents.
That is exact attribution rather than inference from adjacency, which is what makes
a multi-turn transcript readable as turns instead of a flat list. (The first
version of this document claimed the field was on every record. It is on every
*prompt*; the chain is what covers the rest. Verified by walking all 14
transcripts.)

### Assistant message → `llm` step

**The format writes one record per content block, all sharing `message.id`.** A
real message looks like this:

```jsonl
{"type":"assistant","uuid":"u1","parentUuid":"u0","timestamp":"…:04.000Z","message":{"id":"msg_1","content":[{"type":"thinking",…}]}}
{"type":"assistant","uuid":"u2","parentUuid":"u1","timestamp":"…:04.100Z","message":{"id":"msg_1","content":[{"type":"text",…}]}}
{"type":"assistant","uuid":"u3","parentUuid":"u2","timestamp":"…:04.200Z","message":{"id":"msg_1","content":[{"type":"tool_use",…}]}}
```

Grouping on `message.id` is therefore not an optimisation, it is **required**: three
records are one API response. Observed group shapes across the samples include
`thinking,text,tool_use` (35×), `tool_use` alone (23×), `text,tool_use` (15×),
`thinking,thinking,tool_use,tool_use` (3×) and `thinking,thinking,tool_use,tool_use,tool_use` (1×).

| agentarena | Claude Code |
| --- | --- |
| `span.id` | `stableId(traceId, "llm", message.id)` |
| `parentId` | the turn span from `promptId` |
| `name` / `model` | `message.model` (`claude-sonnet-4-6`, …) |
| `start` | **the request instant** — see below |
| `end` | timestamp of the group's last record |
| `usage` | `input_tokens`, `output_tokens`, `cache_read_input_tokens`, `cache_creation_input_tokens` |
| `attributes.blockRecords` | how many records were merged (1, 2, or 3) |
| `attributes.contentTypes` | `["thinking","text","tool_use"]` |
| `attributes.stopReason` | `tool_use`, `end_turn`, `stop_sequence` |
| `attributes.startAnchor` | `prompt` \| `tool-result` \| `interrupt` \| `notice` \| `none` |

**Usage is read from the first record only.** Every block record of a group repeats
the same counters (verified on all 249), so summing them would multiply a single
response's tokens by its block count — 3× on a third of real messages, which would
make Claude Code look three times more expensive than it is.

### Request latency, and why `start` is not the record's own timestamp

The record timestamp is when the response was **persisted**. The request went out
when the record its `parentUuid` points at was written. So:

```
llm.start = parent record's timestamp    (walking over attachment/snapshot noise)
llm.end   = last block record's timestamp
```

Measured on real files, anchored steps run 1.9s–111.6s (median 8.8s over 67
anchored steps in the largest transcript); the block-to-block width of the same
messages is 0–9.1s, median 1.2s. The anchor therefore recovers 7.6s of median
latency per call that the obvious formula reports as near-instant inference. This
is the same two-clock lesson as the pi adapter, with a different mechanism.

Two corrections were needed, both found by looking at outliers rather than trusting
the first formula:

1. **An llm span must not grow to cover the tool it called.** The first version
   extended `llm.end` to the tool's result so the step "contained" its tool. That
   made every tool span in the sample overlap its parent and reported waiting time
   as generation time — the exact bug the pi adapter's comment documents for
   tool spans. The step now ends when its last block was written; the turn's width
   covers the waiting.
2. **A gap after an interrupt is not latency.** The first version produced a
   3056s "request" — 51 minutes — because the parent of the next record was an
   interrupt notice (06:06:19) and the human simply walked away; the transcript's
   answer to that record is a `<synthetic>` "No response requested." written at
   06:57:15. Two such records exist in the sample (3056.1s and 38.0s), and both
   are now zero-width `synthetic error` spans with `startAnchor: "none"` — they are
   not model work, so they must not be timed as if they were. For everything else
   the walk records *what it anchored on* (`startAnchor`), so a reader can tell a
   measurement from a lower bound. In that file: 8 prompt-anchored steps (median
   8.0s), 59 tool-result-anchored (median 8.8s), 2 synthetic. Across the three real
   sessions, 67 anchored steps span 1.9s–111.6s, median 8.8s.

3. **A tool call starts at its own block's record.** A message's blocks are
   separate records, and one message can issue two calls half a second apart
   (8 messages across the 14 transcripts issue two calls; 5 of 23 tool spans in
   one transcript). The first version stamped every call in a message with the
   message's *last* record, which gave the earlier call a zero-width span and threw
   its execution time away — 5 of 101 tools across the samples read as
   instantaneous, and `busyMs` silently missed the work. Each call now carries
   the persistence time of the record its `tool_use` block arrived in, and across
   all 101 tool spans in the 14 real transcripts **none** is zero-width (median
   4.0s, p90 117s).

4. **A slash command is not a prompt.** `/model`, `/exit` and `!bash` invocations
   are written as ordinary plain-string user records, so the obvious prompt test
   ("string content") turned 13 of 37 into user turns — a transcript where the
   human typed four things showed ten turns, six of them shell text with ANSI
   escapes in the prompt body. Plumbing is now classified by its leading element
   name and kept as a `notice` span with `attributes.plumbing`. A promptId that
   never became a turn is no longer attached to a notice, so the tree has no
   dangling parent references.

### `tool_use` + `tool_result` → `tool` span

| agentarena | Claude Code |
| --- | --- |
| `span.id` | `stableId(traceId, "tool", tool_use.id)` |
| `parentId` | the `llm` span that issued it |
| `name` | `tool_use.name` (`Bash`, `Edit`, `Read`, …) |
| `start` | timestamp of **its own** `tool_use` record (not the message's last) |
| `end` | timestamp of the `tool_result` record |
| `status` | `ok` \| `error` (`is_error`) \| `cancelled` (user rejection) |
| `content[0]` | `{type:"toolResult", text, isError}` from `tool_result.content` |
| `attributes.input` | the `tool_use.input` object, truncated |

The result arrives as a `type:"user"` record whose `message.content` is an
**array** holding `{type:"tool_result", tool_use_id, content}`, matched to the call
by `tool_use_id`. `content` was a plain string in 101/101 samples; the sibling
`toolUseResult` field holds structured output (`{stdout, stderr, interrupted}` for
Bash, `{filePath, oldString, newString, structuredPatch}` for Edit) and is used for
attributes, not as the authoritative text.

**Rejection is not failure.** A denied tool call comes back as
`toolUseResult: "User rejected tool use"` with `is_error: true`. It is mapped to
`status: "cancelled"` with `errorMessage: "user rejected the tool call"`, because
the tool did not fail — the human declined it, and counting it as an error inflates
the error total with a deliberate choice.

### Interrupts

The CLI writes an interrupt as a `user` record whose content is a text block
starting `[Request interrupted by user`. Two forms occur (`…]`, seen 1×, and
`… for tool use]`, seen 2×). They arrive **minutes** after the message they
cancelled — in the two samples, 19.8 and 57.7 minutes after their turn's prompt,
because the human left and came back — so they are deliberately *not* treated as
prompts:

- the span gets `role: "interrupt"`, which keeps it out of the turn-opening rule
  (only `role: "user"` opens a turn);
- the turn it belongs to is marked `status: "cancelled"` and gets
  `attributes.interruptedAt`;
- any tool call still open is closed **at the interrupt instant**, not left running
  and not given an invented duration.

### Turns

The harness writes its own turn width as `type:"system"`, `subtype:"turn_duration"`,
with `durationMs` and `messageCount`. Both are kept:

| agentarena | Claude Code |
| --- | --- |
| `turn.end` | `max(last record in turn, start + durationMs)` |
| `attributes.declaredDurationMs` | `durationMs` (the harness's number) |
| `attributes.declaredMessageCount` | `messageCount` |
| `attributes.durationMs` | the width actually drawn |

The two differ by the file-write gap (tens of ms), which is why both are kept
rather than one replacing the other: the declared number is a measurement of the
turn, the record timestamps are measurements of the disk. A turn with no declared
duration falls back to its last record, and says so by omitting the attribute.

---

## 4. What cannot be mapped

| Claude Code concept | fate | why |
| --- | --- | --- |
| **Streaming / time-to-first-token** | **unmapped** | the format records only when a block was persisted. No token timings exist anywhere in the file. `usage` gives totals, not a curve. |
| **Cost** | **unmapped** | no dollar figures are written. `trace.totals.cost` stays 0; tokens are mapped, price is not (and must not be invented from a price table that changes). |
| **`isSidechain` (subagent) transcripts** | collapsed to one `custom` span | the sidechain records are in the same file, but their branch is not reconstructible: the observed samples had `isSidechain:false` on every record, and the subagent's own records live in `<sessionId>/` which this adapter does not read. One span records "N sidechain records, unmapped" instead of pretending. |
| **`attachment` injected context** | no span; counted on the root | skill listings, deferred-tool deltas and edit notices have no duration and no outcome, so a span would be a zero-width decoration. Their types and counts go on the root span's `attributes.injectedContext`, because they do inflate the next request's input tokens. |
| **`file-history-snapshot` / `queue-operation` / `mode` / `permission-mode` / `last-prompt`** | dropped | bookkeeping. `last-prompt` duplicates a prompt; the rest have no conversation content. Counted in `skipped`, never emitted as `unknown` spans. |
| **`requestId`** | attribute only | it identifies an API call, not a unit of work. Useful in the detail panel, not as a span. |
| **Thinking blocks' duration** | zero-width | no timing exists. Content is preserved (truncated at 4000 chars), width is 0, and the position is the message start — the same rule as the pi adapter, so the two harnesses render comparably. |
| **Git branch / CLI version / entrypoint** | root-span attributes | not spans, but they explain a run's behaviour and cost nothing to keep. |

### What is marked unknown, and why

**What is genuinely unknown is the streaming and the money.** No record carries
TTFT, per-token timing or cost, so none of those fields are invented; the spans
carry the timings that do exist and `cost` stays 0. Everything else that could
not be mapped is listed in the table above with its reason.

**Nothing about the harness name is unknown any more.** It used to be: the
schema's `TraceSource.harness` was a closed union — `"pi" | "arena" | "otel" |
"unknown"` — with no member for a second harness, so this adapter said
`"unknown"` and repeated the real name on the root span (PR #12). Opening that
field was the follow-up it called for, and it is now a validated string in both
implementations, so this adapter declares `source.harness: "claude-code"` and a
reader can tell Claude Code from pi from a hand-built trace by looking at
`source`, which is the field the sidebar shows.

The name is still repeated per span as `attributes.harness` /
`tags: ["harness:claude-code"]`, because those are what a span filter reads.
`attributes.harnessLabel` is the span-level copy; it is not a note about a
compromise, just the same fact at a different altitude.

**A name this build has never heard of is still carried.** `harness` accepts any
valid label (≤ 64 characters of `[A-Za-z0-9_.:-]`, no surrounding space) on both
servers, and an unusable one — empty, `"two words"`, a control character — becomes
`"unknown"` rather than failing the trace: a bad label is not a reason to lose a
session's spans. `KNOWN_HARNESSES` in `packages/schema/src/types.ts` and
`Harness::KNOWN` in `agentarena-core/src/model.rs` list the names this build ships
with; they are documentation, not an allow-list.

**Unparseable lines** are skipped and reported once as a `TraceIssue`
(`missing-timestamp`, "N unparseable line(s) skipped"), never silently dropped.
A live session's torn final line is held back by the reader, so it produces no
issue at all — an issue that fires on every poll of a live file would be noise.

---

## 5. Delivery: polling, not `fs.watch`, and the push endpoint

**Polling at 250ms.** `fs.watch` on Linux reports `rename` for the atomic replace
the CLI performs, and gives no promise about how much of the last line has landed.
A stat poll per file plus an incremental byte-offset reader is simpler to reason
about and cheaper: a quiet file costs one `stat`.

**Incremental reading.** `readChunk` returns only whole lines and advances by
**bytes**, keeping the torn tail for the next pass. Advancing by characters (the
obvious bug) re-reads every line containing a multi-byte character forever; there
is a test with Japanese text and an em dash for exactly that.

**`POST /api/runs`,** with a whole trace. The live endpoints allocate their own id
per start (`live_<time>_<rand>`), so a watcher that restarts — or follows three
sessions at once — would leave duplicate runs of one session in the sidebar. The
trace id here is derived from the session id, so republication is an upsert and a
restart does not duplicate anything. Both servers already implement the route, so
the adapter required **no server change**.

**Dedupe.** A file whose byte offset did not move is not re-adapted or re-POSTed;
the last delivered trace id is remembered per follower. Without this, a 250ms poll
re-posts the same span tree four times a second.

---

## 6. Proof

Run against a real transcript from this machine
(`~/.claude/projects/-home-haojunsecondbrain-second-brain/8d8476c7-….jsonl`,
0.70MB, 323 records of which 211 are conversation, spanning 2h47m):

```
$ node packages/claude-trace/dist/cli.js show --root ~/.claude/projects
Run migration command with second brain reference
  spans     141  agent:1 message:10 llm:69 tool:61
  span wall 10018.7s  trace 10018.745s
  totals    141 spans, 69 llm, 61 tools, 2 errors, 4525913 tokens, busy 5458.9s

$ node packages/claude-trace/dist/cli.js show --root ~/.claude/projects \
    --session ff0c44da-28a0-47db-af43-574b5c0e8f0e     # second sample
Plan migration from nanoclaw to hermes agent
  spans     53  agent:1 message:10 llm:19 tool:23   (4 user turns, 6 notices)
  span wall 3865.5s
  totals    53 spans, 19 llm, 23 tools, 1 errors, 1043808 tokens, busy 431.4s

$ node packages/claude-trace/dist/cli.js show --root ~/.claude/projects \
    --session 5c67e36d-9d38-493a-ab71-28d7dddf5539     # the awkward one
there is some error when i try to do bash script/migrate/bootstrap-hetzner.sh…
  spans     47  agent:1 message:9 llm:20 tool:17    (1 user turn, 7 notices, 1 interrupt)
  totals    47 spans, 20 llm, 17 tools, 6 errors, 593960 tokens, busy 1063.6s
```

Across all 14 transcripts: 11 one-shot branch-naming sessions of 3 spans each, and
three real sessions of 141/53/47 spans. 101 tool spans, 0 zero-width, 0 unresolved
parent ids. The third sample is the one that matters: it is mostly plumbing (a
`/exit`, two `!bash` attempts and an interrupt) around a single real prompt, which
is exactly the shape that made the slash-command bug obvious.

- 69 steps from 249 assistant records: 3.6 records per message, which is the
  block-per-record split being grouped correctly.
- 61 tool spans, **every one** with a result record: 57 `ok`, 2 `error` (the tool
  failed), 2 `cancelled` (the human declined it). No `missing-timestamp` issue —
  that path exists for a transcript cut mid-call, which none of the samples is.
- `busyMs` 5458.9s against `durationMs` 10018.8s: the difference is the human
  thinking between prompts, which is the point of the union rule.

Against the real server (`agentarena/target/debug/agentarena --serve --data-dir
/tmp/aa-data --port 4477`, Rust binary, empty data dir), one `watch --once` pass
over `~/.claude/projects` published 14 traces, 0 errors, and `GET /api/runs`
returned all 14 with plausible totals — the 141-span run reports 69 llm, 61 tools,
2 errors, 4,525,913 tokens, 5458.9s busy against 10018.7s wall, and the awkward
sample reports 4 user turns beside 6 notices, which is the plumbing split visible
in the run list rather than hidden in it. A second identical
pass published 14 again and the store still held **14** files: republication is an
upsert, so a watcher restart cannot duplicate a session in the sidebar.

The push path is also covered by `test/watch.test.ts`, which stands up a real
`POST /api/runs` stub and asserts that a projects root of three sessions produces
three traces, that an unchanged file is not re-posted, that an appended file is
re-posted under the **same** id, and that a refused POST is counted rather than
swallowed.

---

## 7. Adding the next harness

`discover.ts` is the only harness-specific I/O. For Codex CLI or Gemini CLI:

1. write a `raw.ts` for their record shape (or reuse this one if it is close);
2. write the four passes in `adapt.ts` against their turn/tool concepts;
3. keep `watch.ts` verbatim — it only needs a `listTranscripts`-shaped function
   and a `followTranscript`;
4. add the file's format quirks to this document's §3 table as **verified counts**.

The rule that made this adapter trustworthy: every claim in §3 was checked against
a real file before it was written down, and the four claims that turned out to be
wrong — llm width, interrupt gaps, tool start times, and slash commands — are
recorded here with the outliers that exposed them. All four were found by
validating a claim against the files, not by re-reading the code: three from spans
that looked implausible, one from re-counting the records the claim was about.
