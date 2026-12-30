import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

const proxy = { "/api": "http://127.0.0.1:8080" };
const nodeMajor = Number.parseInt(process.versions.node, 10);

export default defineConfig({
  base: process.env.VITE_BASE_PATH || "/",
  plugins: [react(), tailwindcss()],
  // A filtered production build must work without a prebuilt protocol/dist.
  resolve: {
    alias: { "@hjm/protocol": fileURLToPath(new URL("../../packages/protocol/src/index.ts", import.meta.url)) },
  },
  server: { host: "127.0.0.1", port: 1421, strictPort: true, proxy },
  preview: { host: "127.0.0.1", proxy },
  test: {
    environment: "jsdom",
    setupFiles: ["./src/__tests__/setup.ts"],
    restoreMocks: true,
    unstubGlobals: true,
    ...(nodeMajor >= 25 ? { execArgv: ["--no-experimental-webstorage"] } : {}),
  },
});
