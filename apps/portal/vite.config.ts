import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

const proxy = { "/api": "http://127.0.0.1:8080" };
const nodeMajor = Number.parseInt(process.versions.node, 10);

export default defineConfig({
  plugins: [react()],
  server: { host: "127.0.0.1", port: 1422, strictPort: true, proxy },
  preview: { host: "127.0.0.1", proxy },
  test: {
    environment: "jsdom",
    setupFiles: ["./src/__tests__/setup.ts"],
    restoreMocks: true,
    unstubGlobals: true,
    ...(nodeMajor >= 25 ? { execArgv: ["--no-experimental-webstorage"] } : {}),
  },
});
