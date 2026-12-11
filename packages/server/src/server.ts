import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { mkdir, open, readFile, readdir, rename, rm, stat } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import type { Span, Trace } from "@agentarena/schema";
import { readableTrace, refreshTrace, SPAN_KINDS, SPAN_STATUSES, validateSpans } from "@agentarena/schema";
import { listSessionFiles, loadSessionTrace, newestSessionFile } from "@agentarena/pi-trace";

/**
 * The local trace server.
 *
 * Two jobs, one process, one port:
 *
 *  1. Storage/ingest for runs (`/api/*`): agents POST spans live; the viewer
 *     reads traces back. Everything lives under `.agentarena/` in the project.
 *  2. Hosting for the built viewer (`/`), so `agentarena open` is one command.
 *
 * Deliberately dependency-free: node:http only. The whole point of this tool is
 * "works offline, trust nothing, no accounts", so a framework would be ironic.
 * It binds to loopback by default.
 */

export interface ServerOptions {
  port?: number;
  host?: string;
  /** Where traces and run state live. Defaults to `<cwd>/.agentarena`. */
  dataDir?: string;
  /** Directory of the built viewer to serve at `/`. Optional. */
  viewerDir?: string;
  /** Sessions root for the pi adapter. */
  sessionsRoot?: string;
  /** Called for every request; the CLI uses it for logging. */
  log?: (line: string) => void;
}

export interface AgentArenaServer {
  server: Server;
  url: string;
  close: () => Promise<void>;
}

const MAX_BODY_BYTES = 32 * 1024 * 1024;

/**
 * A request the client can fix: malformed JSON, a body over the cap, a run id
 * that does not exist. These must never surface as 500 -- a 500 says "the
 * server is broken" and is what a viewer retries or reports, when the truth is
 * "that request was wrong" and retrying it will fail the same way forever.
 */
class ClientError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "ClientError";
    this.status = status;
    this.code = code;
  }
}

export async function startServer(options: ServerOptions = {}): Promise<AgentArenaServer> {
  const port = options.port ?? 4477;
  const host = options.host ?? "127.0.0.1";
  const dataDir = resolve(options.dataDir ?? join(process.cwd(), ".agentarena"));
  const runsDir = join(dataDir, "runs");
  const log = options.log ?? (() => {});

  await mkdir(runsDir, { recursive: true });

  const inFlight = new Map<string, LiveRun>();
  const clients = new Set<ServerResponse>();

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? `${host}:${port}`}`);
    const path = url.pathname;
    log(`${req.method} ${path}`);

    try {
      if (path.startsWith("/api/")) {
        await handleApi(req, res, url, path);
        return;
      }
      if (options.viewerDir) {
        const served = await serveStatic(res, options.viewerDir, path, req.headers.accept ?? "");
        if (served) return;
      }
      sendJson(res, 404, { error: "not_found", path });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log(`error: ${message}`);
      if (error instanceof ClientError) {
        sendJson(res, error.status, { error: error.code, message });
        return;
      }
      sendJson(res, 500, { error: "internal", message });
    }
  });

  async function handleApi(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    path: string,
  ): Promise<void> {
    // --- events stream (SSE) -------------------------------------------------
    if (path === "/api/events") {
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
        "access-control-allow-origin": "*",
      });
      res.write(":connected\n\n");
      clients.add(res);
      const keepAlive = setInterval(() => res.write(":ping\n\n"), 15_000);
      req.on("close", () => {
        clearInterval(keepAlive);
        clients.delete(res);
      });
      return;
    }

    // --- sessions ------------------------------------------------------------
    if (path === "/api/sessions" && req.method === "GET") {
      // withCwd: the directory name is a lossy encoding (it cannot express a
      // `-` in a path), so the sidebar shows the path the session itself
      // recorded. One header read per project directory, not per file.
      const files = await listSessionFiles(options.sessionsRoot, { withCwd: true });
      sendJson(res, 200, { root: options.sessionsRoot ?? null, sessions: files });
      return;
    }

    if (path === "/api/sessions/newest" && req.method === "GET") {
      const cwd = url.searchParams.get("cwd") ?? undefined;
      const file = await newestSessionFile({
        ...(options.sessionsRoot ? { root: options.sessionsRoot } : {}),
        ...(cwd ? { cwd } : {}),
      });
      // A missing session is not an error, but a filtered miss is not the same
      // answer as "there are no sessions at all": say which one happened so a
      // caller can tell an empty root from a cwd that has no sessions yet.
      if (!file) {
        sendJson(res, 200, { file: null, ...(cwd ? { cwd, matched: false } : {}) });
        return;
      }
      sendJson(res, 200, { file, ...(cwd ? { cwd, matched: true } : {}) });
      return;
    }

    if (path === "/api/sessions/load" && req.method === "POST") {
      const body = await readJson<{ file?: string }>(req);
      if (!body.file) {
        sendJson(res, 400, { error: "missing_file" });
        return;
      }
      // A stale sidebar entry must read as "gone", not as a server crash.
      try {
        await stat(body.file);
      } catch {
        sendJson(res, 404, { error: "session_not_found", file: body.file });
        return;
      }
      const trace = await loadSessionTrace(body.file);
      sendJson(res, 200, { trace });
      return;
    }

    // --- runs ----------------------------------------------------------------
    if (path === "/api/runs" && req.method === "GET") {
      const { runs, unreadable } = await listRuns(runsDir);
      sendJson(res, 200, { runs, ...(unreadable.length ? { unreadable } : {}) });
      return;
    }

    if (path === "/api/runs" && req.method === "POST") {
      const trace = await readJson<Trace>(req);
      const problem = traceProblem(trace);
      if (problem) {
        sendJson(res, 400, { error: "invalid_trace", message: problem });
        return;
      }
      // Stored as sent. Repairing on the way out (readableTrace) is what makes a
      // thin capture openable; materialising derived totals into the file would
      // turn our arithmetic into the producer's apparent measurement forever.
      await saveTrace(runsDir, trace);
      broadcast(clients, { type: "run_saved", runId: trace.id });
      sendJson(res, 201, { id: trace.id });
      return;
    }

    const runMatch = path.match(/^\/api\/runs\/([^/]+)$/);
    if (runMatch && req.method === "GET") {
      const id = readId(runMatch[1]!);
      const loaded = await loadRun(runsDir, id);
      // A file that exists but will not parse is not a missing run, and saying
      // so is the only way an operator learns that a write was interrupted: the
      // viewer used to show "no such run" for a file sitting right there.
      if (loaded.problem === "missing") {
        sendJson(res, 404, { error: "run_not_found", id });
        return;
      }
      if (loaded.problem === "unreadable") {
        sendJson(res, 500, { error: "run_unreadable", id, message: loaded.message });
        return;
      }
      const { trace, repairs } = readableTrace(loaded.trace);
      // Name what had to be repaired rather than serving a silently cleaned
      // trace: a run that stored no totals is a fact about the producer, and an
      // operator hunting a broken capture needs to see it.
      sendJson(res, 200, { trace, ...(repairs.length ? { repairs } : {}) });
      return;
    }
    if (runMatch && req.method === "DELETE") {
      const id = readId(runMatch[1]!);
      // Report what was actually removed. `force: true` makes rm succeed on a
      // missing file, which used to answer 200 {deleted} for a run that was
      // never there -- a viewer would drop a row it still had on disk. The other
      // half of the same rule: a delete that FAILED must not answer 404, because
      // that is the answer for "was never there" and the viewer acts on it.
      const deleted = await deleteRun(runsDir, id);
      if (deleted.status === "missing") {
        sendJson(res, 404, { error: "run_not_found", id });
        return;
      }
      if (deleted.status === "failed") {
        sendJson(res, 500, { error: "run_delete_failed", id, message: deleted.message });
        return;
      }
      sendJson(res, 200, { deleted: id });
      return;
    }

    // --- live span ingest ----------------------------------------------------
    if (path === "/api/runs/live/start" && req.method === "POST") {
      const body = await readJson<{ name?: string; cwd?: string; model?: string; provider?: string }>(req);
      const run = new LiveRun(body.name ?? "live run", body);
      inFlight.set(run.trace.id, run);
      broadcast(clients, { type: "run_started", runId: run.trace.id, name: run.trace.name });
      sendJson(res, 201, { runId: run.trace.id });
      return;
    }

    const spanMatch = path.match(/^\/api\/runs\/([^/]+)\/spans$/);
    if (spanMatch && req.method === "POST") {
      const id = readId(spanMatch[1]!);
      const run = inFlight.get(id);
      if (!run) {
        sendJson(res, 404, { error: "live_run_not_found", id });
        return;
      }
      const payload = await readJson<Span | Span[]>(req);
      const spans = Array.isArray(payload) ? payload : [payload];
      // A span closes by POSTing only the fields that changed
      // (`{id, end, status}`), which is exactly what `packages/arena/src/cli.ts`
      // sends and what `RunSink.close(id, patch)` documents. Storing that
      // fragment as a whole span replaced the span it named, so every live run
      // saved with `end: null` and `status: "running"` -- and once the check
      // below started validating field types, the close was rejected outright
      // with `has no string name`. The patch is merged into the span it names;
      // an unknown id still inserts, so a first post works either way.
      const merged = spans.map((span) => run.merge(span));
      // Validate the whole batch before storing any of it: a caller that gets
      // "400 invalid_span at index 1" can fix its recorder, but a caller whose
      // batch half-landed has to guess. This is also the boundary a third-party
      // harness posts to, and a span with no id does not merely look odd -- it
      // collides on the undefined key in buildForest, so the viewer shows the
      // run as empty while the server had every span. Validation runs on the
      // merged span, so a close patch is judged by what it produces, not by the
      // three fields it chose to send.
      const problem = spanProblem(merged);
      if (problem) {
        sendJson(res, 400, { error: "invalid_span", message: problem });
        return;
      }
      const stored = merged as Span[];
      for (const span of stored) run.addSpan(span);
      broadcast(clients, { type: "spans", runId: id, spans: stored });
      sendJson(res, 202, { accepted: stored.length });
      return;
    }

    if (path === "/api/runs/live/finish" && req.method === "POST") {
      const body = await readJson<{ runId: string }>(req);
      const run = inFlight.get(body.runId);
      if (!run) {
        sendJson(res, 404, { error: "live_run_not_found", id: body.runId });
        return;
      }
      const trace = run.finish();
      await saveTrace(runsDir, trace);
      inFlight.delete(trace.id);
      broadcast(clients, { type: "run_finished", runId: trace.id });
      sendJson(res, 200, { id: trace.id });
      return;
    }

    if (path === "/api/health") {
      sendJson(res, 200, {
        ok: true,
        version: "0.0.0",
        liveRuns: inFlight.size,
        dataDir,
      });
      return;
    }

    sendJson(res, 404, { error: "unknown_endpoint", path });
  }

  await new Promise<void>((resolvePromise, rejectPromise) => {
    server.once("error", rejectPromise);
    server.listen(port, host, () => resolvePromise());
  });

  // Read the bound port back off the socket: with `port: 0` the OS assigns one,
  // and callers need the real address to talk to the server.
  const address = server.address();
  const boundPort = typeof address === "object" && address !== null ? address.port : port;
  const url = `http://${host}:${boundPort}`;

  return {
    server,
    url,
    close: async () => {
      for (const client of clients) client.end();
      clients.clear();
      await new Promise<void>((resolvePromise) => server.close(() => resolvePromise()));
    },
  };
}

/** One in-progress trace, mutated by span POSTs. */
class LiveRun {
  readonly trace: Trace;
  private readonly spanIndex = new Map<string, Span>();

  constructor(name: string, meta: { cwd?: string; model?: string; provider?: string }) {
    const now = Date.now();
    this.trace = {
      id: `live_${now.toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
      name,
      ...(meta.cwd ? { cwd: meta.cwd } : {}),
      ...(meta.model ? { model: meta.model } : {}),
      ...(meta.provider ? { provider: meta.provider } : {}),
      startedAt: now,
      endedAt: null,
      source: { harness: "arena" },
      spans: [],
      links: [],
      issues: [],
      totals: {
        spanCount: 0,
        llmCalls: 0,
        toolCalls: 0,
        errors: 0,
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        cost: 0,
        durationMs: 0,
        busyMs: 0,
      },
    };
  }

  /**
   * The span a posted payload describes: the stored span when the id is known,
   * with the payload's fields laid over it, otherwise the payload itself as a
   * new span. This is what makes `close(id, patch)` mean what its name says.
   */
  merge(patch: unknown): unknown {
    const candidate = (patch ?? {}) as Partial<Span>;
    const existing = typeof candidate.id === "string" ? this.spanIndex.get(candidate.id) : undefined;
    const base = existing ?? {};
    return { ...base, ...candidate, traceId: this.trace.id };
  }

  addSpan(span: Span): void {
    this.spanIndex.set(span.id, span);
    this.trace.spans = [...this.spanIndex.values()];
  }

  finish(): Trace {
    const endedAt = Date.now();
    const validated = validateSpans(this.trace.spans);
    return refreshTrace({
      ...this.trace,
      spans: validated.spans,
      issues: [...this.trace.issues, ...validated.issues],
      endedAt,
    });
  }
}

interface RunSummary {
  id: string;
  name: string;
  harness: string;
  startedAt: number;
  endedAt: number | null;
  totals: Trace["totals"];
}

/** A saved run on disk that cannot be read back, reported instead of skipped. */
export interface UnreadableRun {
  file: string;
  message: string;
}

async function listRuns(runsDir: string): Promise<{ runs: RunSummary[]; unreadable: UnreadableRun[] }> {
  let files: string[];
  try {
    files = await readdir(runsDir);
  } catch {
    return { runs: [], unreadable: [] };
  }
  const summaries: RunSummary[] = [];
  const unreadable: UnreadableRun[] = [];
  for (const file of files) {
    if (!file.endsWith(".json")) continue;
    try {
      const text = await readFile(join(runsDir, file), "utf8");
      // Every field of the summary goes through the same boundary the run
      // endpoint uses. Reading `trace.id`/`name`/`startedAt` off the raw JSON was
      // the same mistake as reading its `totals`: the type says they are there,
      // nothing enforced it, and the sidebar formats all of them.
      const { trace } = readableTrace(JSON.parse(text));
      summaries.push({
        id: trace.id,
        name: trace.name,
        harness: trace.source.harness,
        startedAt: trace.startedAt,
        endedAt: trace.endedAt,
        totals: trace.totals,
      });
    } catch (error) {
      // Skipping silently is how a run disappears from the sidebar with no
      // explanation: the file is there, the list is shorter, and nothing says
      // why. Name it -- a JSON parse error alone ("Expected ',' or '}' after
      // property value in JSON at position 14") says what went wrong but not
      // which of a hundred runs it happened to.
      unreadable.push({ file, message: `${file}: ${(error as Error).message}` });
    }
  }
  summaries.sort((a, b) => b.startedAt - a.startedAt);
  return { runs: summaries, unreadable };
}

type LoadResult =
  | { trace: Trace; problem?: undefined; message?: undefined }
  | { trace?: undefined; problem: "missing" | "unreadable"; message?: string };

/**
 * Read a saved run, distinguishing "there is no such file" from "the file is
 * there and cannot be parsed".
 *
 * Both used to collapse into `null` -> 404 run_not_found. A process killed
 * between write and rename leaves a truncated file, and the next request then
 * reported that the run had never existed -- pointing the operator at their URL
 * instead of at the interrupted write.
 */
async function loadRun(runsDir: string, id: string): Promise<LoadResult> {
  const file = join(runsDir, `${safeName(id)}.json`);
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code === "ENOENT" || code === "ENOTDIR") return { problem: "missing" };
    return { problem: "unreadable", message: `could not read ${file}: ${(error as Error).message}` };
  }
  try {
    return { trace: JSON.parse(text) as Trace };
  } catch (error) {
    return { problem: "unreadable", message: `could not parse ${file}: ${(error as Error).message}` };
  }
}

/**
 * Remove a saved run, saying which of the three outcomes happened.
 *
 * `false` used to stand for both "there was nothing to remove" and "it could not
 * be removed", so a read-only runs directory answered 404 run_not_found for a run
 * whose file was still sitting on disk: the viewer dropped the row, and GET on
 * the same id went on answering 200. The GET path already splits missing from
 * unreadable; this keeps the same two apart for delete.
 */
type DeleteResult =
  | { status: "deleted" }
  | { status: "missing" }
  | { status: "failed"; message: string };

async function deleteRun(runsDir: string, id: string): Promise<DeleteResult> {
  const file = join(runsDir, `${safeName(id)}.json`);
  try {
    await rm(file, { force: false });
    return { status: "deleted" };
  } catch (error) {
    const code = (error as { code?: string }).code;
    // ENOENT is the honest "it was already gone", which is a 404 for the caller.
    // Everything else (EACCES on the directory, EISDIR, EROFS) means the file may
    // still be there, and saying "not found" would be a lie the viewer acts on.
    if (code === "ENOENT" || code === "ENOTDIR") return { status: "missing" };
    return { status: "failed", message: `could not remove ${file}: ${(error as Error).message}` };
  }
}

/**
 * Write a run so a reader never observes a half-written file.
 *
 * Writing in place means a process killed mid-write leaves a truncated JSON file
 * under the run's real name, and every later GET answers "no such run" for a run
 * that is listed on disk. Write a sibling temp file, flush it, then rename: a
 * rename within one directory is atomic, so readers see the old file or the new
 * one, never a prefix of either.
 */
async function saveTrace(runsDir: string, trace: Trace): Promise<void> {
  await mkdir(runsDir, { recursive: true });
  const target = join(runsDir, `${safeName(trace.id)}.json`);
  const temp = join(runsDir, `.${safeName(trace.id)}.json.${process.pid}.${Date.now()}.tmp`);
  const handle = await open(temp, "w");
  try {
    await handle.writeFile(JSON.stringify(trace, null, 2), "utf8");
    // Flush before the rename: without fsync the rename can be durable while the
    // contents are not, which is the same truncated file one power cut later.
    await handle.sync().catch(() => undefined);
  } finally {
    await handle.close();
  }
  try {
    await rename(temp, target);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
}

/**
 * A trace with derived totals filled in when the file did not carry them.
 *
 * `POST /api/runs` stores anything with a `spans` array, so a trace can arrive
 * from another harness -- or from an older build -- with no `totals` at all.
 * Both the sidebar (`run.totals.spanCount`) and the top bar
 * (`trace.totals.durationMs`) read the field directly, so a missing object was
 * a crash, not a cosmetic gap. Recomputing from the spans is what the field
 * means; a trace that already carries totals is returned untouched.
 */

function safeName(id: string): string {
  return id.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 160);
}

/**
 * Decode an id out of a path segment, as a client fault when it will not decode.
 * `decodeURIComponent("%E0%A4%A")` throws `URI malformed`, which used to surface
 * as a 500 -- so a URL the caller mangled read as "the server is broken", and
 * the viewer turned that into "server offline".
 */
function readId(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new ClientError(400, "invalid_id", `run id is not valid percent-encoding: ${raw}`);
  }
}

const KIND_NAMES: ReadonlySet<string> = new Set(SPAN_KINDS);
const STATUS_NAMES: ReadonlySet<string> = new Set(SPAN_STATUSES);

/**
 * Why a posted span batch cannot be stored, or null when it can.
 *
 * Field types are checked, not just presence: `{...null}` and `{...{}}` both
 * spread to something the span index will happily hold, and only `buildForest`
 * notices, far away from the caller that could have fixed it.
 */
function spanProblem(spans: readonly unknown[]): string | null {
  for (const [index, item] of spans.entries()) {
    if (!item || typeof item !== "object") return `span at index ${index} is not an object`;
    const candidate = item as Partial<Span>;
    if (typeof candidate.id !== "string" || candidate.id.length === 0) {
      return `span at index ${index} has no string id`;
    }
    if (typeof candidate.name !== "string") return `span at index ${index} (${candidate.id}) has no string name`;
    if (typeof candidate.start !== "number" || !Number.isFinite(candidate.start)) {
      return `span at index ${index} (${candidate.id}) has no finite start`;
    }
    if (!KIND_NAMES.has(candidate.kind as string)) {
      return `span at index ${index} (${candidate.id}) has unknown kind "${String(candidate.kind)}"`;
    }
    if (!STATUS_NAMES.has(candidate.status as string)) {
      return `span at index ${index} (${candidate.id}) has unknown status "${String(candidate.status)}"`;
    }
  }
  return null;
}

/**
 * Why a posted trace cannot be stored, or null when it can.
 *
 * The id matters as much as the span list: it is the handle a caller uses to
 * read the run back, so it may not be silently rewritten. `safeName` maps
 * `a/b` and `a_b` onto the same file, which lost the first run with a 201 and
 * no error anywhere.
 */
function traceProblem(trace: unknown): string | null {
  if (!trace || typeof trace !== "object") return "body is not a trace object";
  const candidate = trace as Trace;
  if (!Array.isArray(candidate.spans)) return "trace.spans must be an array";
  if (typeof candidate.id !== "string" || candidate.id.length === 0) {
    return "trace.id must be a non-empty string";
  }
  if (safeName(candidate.id) !== candidate.id) {
    return `trace.id "${candidate.id}" is not storable as given; use only letters, digits, dot, dash and underscore`;
  }
  if (candidate.id.length > 160) return "trace.id is longer than 160 characters";
  return null;
}

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json",
  ".png": "image/png",
  ".woff2": "font/woff2",
};

/**
 * Serve a file from the built viewer, with a single-page-app fallback.
 *
 * The fallback is for navigations only. A single-page app has exactly one HTML
 * entry point, so any other path is a file the build produced -- and answering
 * a missing one with the shell is how a stale bundle reference becomes
 * "Failed to load module script: Expected a JavaScript module script but the
 * server responded with a MIME type of text/html", a blank page that names the
 * wrong cause and logs a 200.
 */
export async function serveStatic(
  res: ServerResponse,
  root: string,
  path: string,
  accept = "",
): Promise<boolean> {
  const rootDir = resolve(root);
  const relative = path === "/" ? "index.html" : path.replace(/^\/+/, "");
  const full = resolve(rootDir, relative);
  // Containment is a path relationship, not a string prefix: a sibling directory
  // that merely shares the root's characters (`/srv/viewer-secret` next to
  // `/srv/viewer`) must not pass.
  if (full !== rootDir && !full.startsWith(rootDir + sep)) return false;

  // Vite writes every chunk under `assets/`, so a miss there is always a stale
  // or wrong reference rather than a client-side route.
  const isAsset = full.startsWith(join(rootDir, "assets"));
  const wantsHtml = accept.includes("text/html") || relative.endsWith(".html");
  const candidates = !isAsset && wantsHtml ? [full, join(rootDir, "index.html")] : [full];

  for (const candidate of candidates) {
    try {
      const data = await readFile(candidate);
      const ext = candidate.slice(candidate.lastIndexOf("."));
      res.writeHead(200, { "content-type": CONTENT_TYPES[ext] ?? "application/octet-stream" });
      res.end(data);
      return true;
    } catch {
      continue;
    }
  }
  return false;
}

async function readJson<T>(req: IncomingMessage): Promise<T> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      throw new ClientError(413, "body_too_large", `request body over ${MAX_BODY_BYTES} bytes`);
    }
    chunks.push(chunk as Buffer);
  }
  if (chunks.length === 0) return {} as T;
  const text = Buffer.concat(chunks).toString("utf8");
  try {
    return JSON.parse(text) as T;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new ClientError(400, "invalid_json", `request body is not valid JSON: ${detail}`);
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "access-control-allow-origin": "*",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

function broadcast(clients: Set<ServerResponse>, event: unknown): void {
  const frame = `data: ${JSON.stringify(event)}\n\n`;
  for (const client of clients) {
    try {
      client.write(frame);
    } catch {
      clients.delete(client);
    }
  }
}
