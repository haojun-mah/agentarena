import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";

/**
 * Tests run against workspace SOURCE, not build output, so a clean clone can
 * `pnpm test` without `pnpm build` first.
 *
 * CI runs `pnpm typecheck`, then `pnpm test`, then `pnpm build`, so at test time
 * no workspace package has a dist/ yet and `@agentarena/schema` resolves to
 * nothing. Every other tested package already aliases its workspace deps for
 * exactly this reason; the viewer was the one that did not, and its timeline
 * suite failed in CI with `Failed to resolve entry for package
 * "@agentarena/schema"` while passing locally against a stale dist/. Source
 * resolution also means the viewer tests exercise the schema code being edited,
 * rather than a build of it from some earlier commit.
 */
export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      "@agentarena/schema": fileURLToPath(new URL("../../packages/schema/src/index.ts", import.meta.url)),
    },
  },
});
