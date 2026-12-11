---
name: agentarena-trace
description: Make this agent's activity visible in agentarena by pushing spans to its trace server. Use when a harness should show up in the agentarena viewer without a pi session diary — session/turn/tool spans, tokens, errors, durations — or when asked to add trace push, emit spans, or integrate agentarena.
---

# Pushing traces into agentarena

agentarena normally watches pi session diaries. This skill is the other path: a
harness with no diary **pushes** one trace-shaped JSON document to a running
trace server and appears in the viewer like any other. One route, one body, one
command:

```console
$ agentarena emit '{"id":"my-run","spans":[]}'
my-run
```

Full specification: `docs/TRACE-PROTOCOL.md`. This page is what you need while
writing the emitter.

## What to send

A **run** is one session: an id, a name, and a flat list of **spans** linked by
`parentId`. The payload is cumulative — send the whole trace every time; the same
`id` replaces the run. That is the live-capture model: keep the trace, append,
emit.

Required: `id` (letters, digits, `.`, `-`, `_`, ≤160 chars) and `spans`, where
each span needs an `id` and a numeric `start`. Optional: everything else. Omit
`totals` (the server derives it), omit `traceId` on spans (filled from the run
id). `"endedAt": null` means "still running" and is kept as null — set it to a
number at session end.

```json
{
  "id": "my-harness-001",
  "name": "fix the parser bug",
  "startedAt": 1717243200000,
  "source": { "harness": "unknown", "sessionId": "my-harness/001" },
  "spans": [
    { "id": "turn-1", "kind": "llm", "name": "claude-sonnet-4-5",
      "start": 1717243200000, "end": 1717243202500, "status": "ok",
      "usage": { "input": 1200, "output": 180 },
      "content": [{ "type": "text", "text": "Let me read the parser." }] },
    { "id": "tool-1", "parentId": "turn-1", "kind": "tool", "name": "read_file",
      "start": 1717243202500, "end": 1717243202600, "status": "ok",
      "content": [{ "type": "toolResult", "toolCallId": "t1",
                    "toolName": "read_file", "text": "…", "isError": false }] }
  ]
}
```

Kinds: `agent`, `llm`, `tool`, `thinking`, `message`, `retrieval`, `embedding`,
`loop`, `node`, `error`, `custom`. Statuses: `ok`, `error`, `running`,
`pending`, `cancelled`. Times are **epoch milliseconds**.

## The one-liner

```console
$ agentarena emit @trace.json                     # POSTs to 127.0.0.1:4477
$ agentarena emit @trace.json --url http://host:4477
$ agentarena emit "$JSON" --id my-run             # when the payload has no id
r1                                                 # prints the run id
```

`--url` defaults to `http://127.0.0.1:4477` or `$AGENTARENA_URL`. Exit code 1
means the server refused it, and stderr carries the server's own message
(`trace.id must be a non-empty string`). `--dry-run` prints the request instead.

No binary? The same call with `curl`:

```console
$ curl -sS -X POST http://127.0.0.1:4477/api/runs \
    -H 'content-type: application/json' -d @trace.json
{"id":"my-harness-001"}
```

Emit must never be on the critical path: if it fails, log and continue. The
payload is cumulative, so the next successful emit lands everything.

## When to emit

| moment | what you add or close |
| --- | --- |
| session start | the run with one open `agent` span |
| turn start | an `llm` span, `{status:"running", end:null}` |
| turn end | that span's `end`, `status`, `usage`, `content` |
| tool call | a `tool` span child of the turn, still running |
| tool result | that span's `end`, `status`, plus a `toolResult` content block |
| error | `status:"error"` and `errorMessage` on the span that failed |
| compaction | a `custom` span named `compaction`, token counts in `attributes` |
| session end | `endedAt` set to a number, and every open span closed |
| heartbeat | re-emit unchanged every ~10–30 s while work is in flight |

## Worked example: a shell recorder

No SDK, no binary — a bash loop that keeps one JSON file and re-emits it. This
is the shape the proof run in `scripts/prove-push.mjs` drives, through the real
`agentarena emit`.

```bash
#!/usr/bin/env bash
set -euo pipefail
RUN_ID="demo-$$"; TRACE="$(mktemp)"; EMIT=(agentarena emit @$TRACE)
now() { date +%s%3N; }
# 1. session start — the run exists before any work does
start=$(now)
jq -n --arg id "$RUN_ID" --argjson t "$start" '
  {id:$id, name:"fake non-pi session", startedAt:$t,
   source:{harness:"unknown", sessionId:("demo/"+$id)},
   spans:[{id:"session", kind:"agent", name:"demo-harness",
           start:$t, end:null, status:"running"}]}' > "$TRACE"
"${EMIT[@]}"                                  # → prints the run id

# 2. a turn with a tool call inside it
turn_start=$(now)
jq --argjson s "$turn_start" '.spans += [{id:"turn-1", parentId:"session",
   kind:"llm", name:"demo-model", start:$s, end:null, status:"running",
   usage:{input:900, output:120}}]' "$TRACE" > "$TRACE.new" && mv "$TRACE.new" "$TRACE"
tool_start=$(now); "${EMIT[@]}"
jq --argjson s "$tool_start" '.spans += [{id:"tool-1", parentId:"turn-1",
   kind:"tool", name:"grep", start:$s, end:null, status:"running"}]' "$TRACE" \
   > "$TRACE.new" && mv "$TRACE.new" "$TRACE"; "${EMIT[@]}"

# 3. close the tool, then the turn
tool_end=$(now)
jq --argjson e "$tool_end" '(.spans[] | select(.id=="tool-1")) +=
   {end:$e, status:"ok", content:[{type:"toolResult", toolCallId:"c1",
    toolName:"grep", text:"42 matches", isError:false}]}' "$TRACE" \
   > "$TRACE.new" && mv "$TRACE.new" "$TRACE"
jq --argjson e "$(now)" '(.spans[] | select(.id=="turn-1")) += {end:$e, status:"ok"}' \
   "$TRACE" > "$TRACE.new" && mv "$TRACE.new" "$TRACE"; "${EMIT[@]}"

# 4. session end — close everything, so the run stops looking live
jq --argjson e "$(now)" '.endedAt=$e | .spans |= map(if .end == null then .end=$e | .status="ok" else . end)' \
   "$TRACE" > "$TRACE.new" && mv "$TRACE.new" "$TRACE"; "${EMIT[@]}"
```

The result is a run named "fake non-pi session" in `GET /api/runs` and in the
sidebar, with a turn, a tool call, and measured durations — with no pi session
anywhere.

## Checklist

- [ ] one `id` per session, and the *same* id on every emit (a new id splits the run)
- [ ] cumulative payload: keep the trace, append spans, emit the whole thing
- [ ] leave a span open (`end:null`, `status:"running"`) only while it is running
- [ ] close every span and set `endedAt` at session end
- [ ] epoch millis, never ISO strings or seconds
- [ ] every span has an `id` and a numeric `start` (the two required span fields)
- [ ] no `totals` — the server derives it
- [ ] emit failures are logged, never fatal
- [ ] heartbeat only while work is in flight
