import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ServerResponse } from "node:http";
import { serveStatic, startServer, type AgentArenaServer } from "../src/server.js";

/**
 * The viewer is a single-page app served out of `viewerDir`, but a single-page
 * app has exactly one HTML entry point: everything else at a path with an
 * extension is a file the build produced, and answering a missing one with the
 * shell is how a stale bundle reference turns into "Expected a JavaScript
 * module script but the server responded with a MIME type of text/html".
 */
let base: string;
let viewerDir: string;
let siblingDir: string;
let server: AgentArenaServer;

beforeAll(async () => {
  base = await mkdtemp(join(tmpdir(), "agentarena-static-"));
  viewerDir = join(base, "viewer");
  siblingDir = join(base, "viewer-secret");
  await mkdir(join(viewerDir, "assets"), { recursive: true });
  await mkdir(siblingDir, { recursive: true });
  await writeFile(join(viewerDir, "index.html"), "<html>app shell</html>");
  await writeFile(join(viewerDir, "assets", "index-abc.js"), "export const x = 1;\n");
  await writeFile(join(siblingDir, "secret.txt"), "TOP SECRET SIBLING");

  server = await startServer({ port: 0, dataDir: join(base, "data"), viewerDir, host: "127.0.0.1" });
});

afterAll(async () => {
  await server.close();
  await rm(base, { recursive: true, force: true });
});

async function get(path: string, init?: RequestInit) {
  const response = await fetch(`${server.url}${path}`, init);
  return { status: response.status, type: response.headers.get("content-type") ?? "", body: await response.text() };
}

describe("serving the built viewer", () => {
  it("serves the shell at the root and on a client-side route", async () => {
    const root = await get("/");
    expect(root.status).toBe(200);
    expect(root.body).toBe("<html>app shell</html>");

    const route = await get("/runs/some-deep-route", { headers: { accept: "text/html" } });
    expect(route.status).toBe(200);
    expect(route.type).toContain("text/html");
    expect(route.body).toBe("<html>app shell</html>");
  });

  it("serves a real asset with its own content type", async () => {
    const asset = await get("/assets/index-abc.js");
    expect(asset.status).toBe(200);
    expect(asset.type).toContain("text/javascript");
    expect(asset.body).toBe("export const x = 1;\n");
  });

  it("answers 404 for a missing asset instead of the app shell", async () => {
    const stale = await get("/assets/index-STALE.js");
    expect(stale.status).toBe(404);
    expect(stale.body).not.toContain("app shell");
  });

  it("answers 404 for a missing file at the root", async () => {
    const icon = await get("/favicon.ico");
    expect(icon.status).toBe(404);
    expect(icon.body).not.toContain("app shell");
  });

  it("does not serve a file from a sibling of the viewer root", async () => {
    // A literal `..` never survives WHATWG URL parsing, so this reaches the
    // serving function directly: the containment check itself is what is under
    // test, not the parser in front of it.
    const written: Array<{ status?: number; body?: string }> = [];
    const fake = {
      writeHead(status: number) {
        written.push({ status });
        return fake;
      },
      end(data?: string) {
        written[written.length - 1]!.body = data ?? "";
        return fake;
      },
    } as unknown as ServerResponse;

    const served = await serveStatic(fake, viewerDir, "/../viewer-secret/secret.txt", "text/html");
    expect(served).toBe(false);
    expect(written).toEqual([]);

    // A prefix-sharing sibling directory is the case the old string-prefix check
    // got wrong, so name it explicitly.
    const sibling = await serveStatic(fake, viewerDir, "/../viewer-secret/secret.txt", "");
    expect(sibling).toBe(false);
  });
});
