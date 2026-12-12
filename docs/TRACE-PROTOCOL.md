# The trace push protocol

How any agent harness puts its activity into agentarena, without changing
agentarena and without being pi.

agentarena watches pi session diaries (`~/.pi/agent/sessions/*.jsonl`) on its own.
That path stays exactly as it is. This document is the *other* half: a harness
that has no diary, or whose diary is not pi's, **pushes** one trace-shaped JSON
document to a running trace server and gets a run in the viewer.

Everything here is one HTTP route, one JSON body, and one helper command:

```console
$ agentarena emit '{"id":"my-run","name":"my run","spans":[...]}'
my-run
```

There is no SDK to install, no agent to wrap, and no registration step. The
payload accepted by `POST /api/runs` is the payload — a shell script with `curl`
is a complete, conforming integration.

## 1. What a run is

A **run** is one agent session as a single JSON file: an id, a name, when it
started and ended, and a flat list of **spans** that form a tree through
`parentId`. A run is written whole — one POST carries the entire list, and
posting the same `id` again replaces the file. That makes a growing capture a
loop, not a protocol feature:

```text
start → emit(trace with 1 span) → emit(trace with 2 spans) → … → emit(trace with N spans)
```

Every intermediate POST is already a readable run, which is what makes a live
capture possible with nothing but a file and a `while` loop.

A **span** is one unit of work, with a start, a duration, and a kind. The kinds
are the vocabulary the viewer draws with (they match the OpenTelemetry GenAI
conventions, so an OTel export round-trips):

| kind | what it is | typical `name` |
| --- | --- | --- |
| `agent` | the session itself; usually one root span | harness or agent name |
| `llm` | one model call | `claude-sonnet-4-5`, `gpt-5` |
| `tool` | one tool invocation, including its result | `bash`, `read_file`, `web_search` |
| `thinking` | a reasoning block with no independent timing | `reasoning` |
| `message` | a user/assistant message that is not a model call | `user`, `assistant` |
| `retrieval` / `embedding` | search / vector work | index or query name |
| `loop` / `node` | arena constructs: a loop body, a composed node | node title |
| `error` | a failure that is not a failed call, e.g. a crash | short reason |
| `custom` | anything else; use `attributes` for the detail | your label |

`status` is `ok`, `error`, `running`, `pending` or `cancelled`. Times are
**epoch milliseconds** — never ISO strings, never seconds.

### Tokens, cost, content

`usage` is per span and every field is optional: `{input, output, cacheRead,
cacheWrite, reasoning, totalTokens, cost}`. `model` and `provider` name the
model on an `llm` span. `content` carries what was actually said, as ordered
blocks: `{type:"text",text}`, `{type:"thinking",text}`, `{type:"toolCall",id,
name,arguments}`, `{type:"toolResult",toolCallId,toolName,text,isError}`,
`{type:"image",mimeType,byteLength?}`, `{type:"json",value}`. `attributes` is
free-form structured detail for anything the schema does not name.

None of the content fields are required. A span with an id, a kind, a name, a
start and a status draws correctly; everything else makes it more useful.

## 2. The payload

```jsonc
{
  "id": "my-harness-2024-06-01T12-00-00",  // required, [A-Za-z0-9._-], ≤160 chars
  "name": "fix the parser bug",             // optional; falls back to id
  "startedAt": 1717243200000,               // optional; falls back to the earliest span
  "endedAt": 1717243260000,                 // optional; null while the run is open
  "cwd": "/home/me/project",                // optional
  "model": "claude-sonnet-4-5",             // optional
  "provider": "anthropic",                  // optional
  "source": {                               // optional
    "harness": "unknown",                   // "pi" | "arena" | "otel" | "unknown"
    "sessionId": "my-harness/session-42"    // optional; your own id for this session
  },
  "spans": [ /* required: an array, possibly empty */ ],
  "links": [],                              // optional; non-tree edges (retry, handoff)
  "issues": [],                             // optional; problems you already know about
  "totals": { /* optional */ }              // see below
}
```

**Required:** `id` and `spans`. `id` must be storable as a filename as given:
letters, digits, `.`, `-`, `_`, at most 160 characters. `spans` must be an array,
and each span needs an `id` and a numeric `start` — those two are what puts a
span on the timeline, and neither can be invented for you.

**Optional, and genuinely optional.** `name` falls back to `id`; `startedAt`
falls back to the earliest span start (epoch 0 if there are no spans); `endedAt`
to the latest finished span **when the key is absent**; `source.harness` to
`unknown`; `links` and `issues` to `[]`.

`"endedAt": null` means "still running" and is kept as null — a live recorder
sends it on every emit, and the server must not close a run the producer has not.
Omit the key entirely (or send a number) to have the end derived.

**`totals` is optional — do not compute it.** If you leave it out, the server
derives the whole thing on the way out: span count, LLM calls, tool calls,
errors, input/output/total tokens, cost, wall-clock duration, and busy time.

If you send a *partial* `totals`, every number you sent is kept and only the
missing keys are derived — so `{"totals":{"cost":0.42}}` is a valid payload, and
`{"errors":0}` means "none", not "derive it". Sending totals is only worth it
when your arithmetic is better than the spans' own (a billed cost that is not
recoverable from per-span usage). The node server stores the body verbatim;
the Rust server stores it through its typed model, so unknown extra fields
are dropped there and derived totals are materialized into the file. Both
serve the same numbers back.

**`traceId` is optional on every span.** It is filled in from the run's `id`.
So are `parentId` (`null`), `status` (`ok`), `kind` (`custom`) and `name` (`""`).
A span with only `{id, kind, name, start, end}` is a complete span.

**Re-posting the same `id` replaces the run.** There is no append route and no
versioning: keep the accumulated trace in memory or in a file and emit it again.
That is the whole live-capture model, and it is idempotent — a retried POST is
the same run, not a duplicate.

### Responses

| status | body | meaning |
| --- | --- | --- |
| `201` | `{"id":"my-run"}` | stored; the run is now in `GET /api/runs` |
| `400` | `{"error":"invalid_trace","message":"…"}` | the message names the field or the span |
| `400` | `{"error":"invalid_json","message":"…"}` | the body is not JSON |
| `413` | `{"error":"body_too_large","message":"…"}` | over 32 MB |

A `400` is meant to be fixed by reading it: it says `trace.id must be a
non-empty string`, `trace.id "a/b" is not storable as given; use only letters,
digits, dot, dash and underscore`, `trace.spans must be an array`, or
`span "s1" must have a numeric start`. When a span is refused, the message names
the span's `id` — a 400 with 400 spans in the body is otherwise unactionable.

## 3. The one-liner

`agentarena emit` reads a payload from an argument or stdin, POSTs it to
`/api/runs`, and prints the run id on stdout (exit 1 on failure, with the
server's own message on stderr):

```console
$ agentarena emit '{"id":"r1","spans":[]}'                  # inline JSON
r1
$ agentarena emit @payload.json                             # or a file
r1
$ cat payload.json | agentarena emit - --url http://127.0.0.1:4477
r1
$ agentarena emit '{"spans":[]}' --id generated-by-me
generated-by-me
$ agentarena emit '{"id":"r1","spans":[]}' --dry-run          # print the request
```

`--url` defaults to `http://127.0.0.1:4477`, or `$AGENTARENA_URL`. `--id` fills
in `trace.id` only when the payload has none, so a recorder that already tracks
its id is not overridden.

The same thing with `curl`, for a harness that cannot shell out to this binary:

```console
$ curl -sS -X POST http://127.0.0.1:4477/api/runs \
    -H 'content-type: application/json' \
    -d '{
      "id": "my-harness-001",
      "name": "one turn, one tool",
      "startedAt": 1717243200000,
      "source": { "harness": "unknown", "sessionId": "my-harness/001" },
      "spans": [
        { "id": "turn-1", "kind": "llm", "name": "claude-sonnet-4-5",
          "start": 1717243200000, "end": 1717243202500, "status": "ok",
          "model": "claude-sonnet-4-5", "provider": "anthropic",
          "usage": { "input": 1200, "output": 180 },
          "content": [
            { "type": "text", "text": "Let me read the parser." },
            { "type": "toolCall", "id": "t1", "name": "read_file",
              "arguments": { "path": "src/parser.ts" } }
          ] },
        { "id": "tool-1", "parentId": "turn-1", "kind": "tool", "name": "read_file",
          "start": 1717243202500, "end": 1717243202600, "status": "ok",
          "content": [
            { "type": "toolResult", "toolCallId": "t1", "toolName": "read_file",
              "text": "…file contents…", "isError": false }
          ] }
      ]
    }'
{"id":"my-harness-001"}
```

That payload has no `totals`, no `traceId` on either span, and no `endedAt`:
the server derives all three. `GET /api/runs` lists it, `GET /api/runs/my-harness-001`
serves it, and the viewer opens it exactly like a pi session.

## 4. When to emit

Emit the whole accumulated trace on each row below. The cost of an emit is one
local HTTP request and a file write; the cost of *not* emitting is a run that
looks idle while it works.

| moment | what changed in the payload | why |
| --- | --- | --- |
| **session start** | new `id`, `name`, `cwd`, `source`, `startedAt`, one open `agent` span | the run appears in the sidebar immediately, before any model call |
| **turn start** | an `llm` span `{status:"running", end:null}` (open) | the viewer shows the call in flight, with its real start |
| **turn end** | that span gets `end`, `status:"ok"`, `usage`, `content` | duration and tokens become measured, not inferred |
| **tool call** | a `tool` span, child of the turn, `status:"running"` | a long tool is visible as a bar, not as silence |
| **tool result** | the same span gets `end`, `status`, and a `toolResult` content block | latency and failure are both readable |
| **error** | `status:"error"` + `errorMessage` on the span that failed | the sidebar's error count and the detail panel fill in |
| **compaction** | a `custom` span named `compaction`, with token counts in `attributes` | explains a gap or a drop in context, retroactively |
| **session end** | `endedAt` set to a number, and every open span closed (`ok` or `cancelled`) | the run stops looking live; totals stop changing |
| **heartbeat** | no change — re-emit the same payload every ~10–30 s | keeps a wedged run distinguishable from a finished one, and survives a server restart |

Two rules of thumb that follow from the model:

- **Emit after the work, not before it.** The trace is a record of what happened;
  an open span means "still happening", so leave a span open only while it is.
- **One id per session, for the session's whole life.** The id is the file name
  and the sidebar row; changing it mid-session splits one run into two.

If the server is not running, an emit fails and nothing else does: the run stays
whatever you last sent, and a later emit lands the whole trace. A run with
`endedAt: null` is a run in progress — the only difference the store draws
between live and finished — so an emitter that never sets it leaves a run that
looks busy forever.
