import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

/**
 * Dev server proxies /api to the trace server so the viewer and the API share
 * an origin in development; in production the server serves `dist/` itself.
 */
export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      "/api": {
        target: process.env.AGENTARENA_SERVER ?? "http://127.0.0.1:4477",
        changeOrigin: true,
      },
    },
  },
  build: {
    outDir: "dist",
    sourcemap: true,
  },
});
