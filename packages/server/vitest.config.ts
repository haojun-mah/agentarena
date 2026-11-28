import { defineConfig } from "vitest/config";
import { fileURLToPath } from "node:url";

/**
 * Tests run against workspace SOURCE, not build output, so a clean clone can
 * `pnpm test` without `pnpm build` first.
 */
export default defineConfig({
  resolve: {
    alias: {
      "@agentarena/schema": fileURLToPath(new URL("../schema/src/index.ts", import.meta.url)),
      "@agentarena/pi-trace": fileURLToPath(new URL("../pi-trace/src/index.ts", import.meta.url)),
    },
  },
});
