import { defineConfig } from "vitest/config";
import { fileURLToPath } from "node:url";

/**
 * Tests run against workspace SOURCE, not build output.
 *
 * The packages depend on each other by name (`@agentarena/schema`), which
 * resolves through node_modules to `dist/`. That makes `pnpm test` on a clean
 * clone fail with "no tests" because dist has never been built. Aliasing to
 * source keeps test order independent of build order.
 */
export default defineConfig({
  resolve: {
    alias: {
      "@agentarena/schema": fileURLToPath(new URL("../schema/src/index.ts", import.meta.url)),
    },
  },
});
