import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

const proxy = {
  "/api": "http://127.0.0.1:8080",
  "/ws": { target: "ws://127.0.0.1:8080", ws: true },
};

const nodeMajor = Number.parseInt(process.versions.node, 10);

export default defineConfig({
  plugins: [react(), tailwindcss()],
  clearScreen: false,
  server: {
    host: "127.0.0.1",
    port: 1420,
    strictPort: true,
    proxy,
    watch: { ignored: ["**/src-tauri/**"] },
  },
  preview: { host: "127.0.0.1", proxy },
  test: {
    environment: "jsdom",
    setupFiles: ["./src/__tests__/setup.ts"],
    restoreMocks: true,
    unstubGlobals: true,
    ...(nodeMajor >= 25 ? { execArgv: ["--no-experimental-webstorage"] } : {}),
  },
});
