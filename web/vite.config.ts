import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

// Build straight into the Worker's assets dir. emptyOutDir stays false so
// install.sh and agent/ binaries in server/public are never wiped; stale
// hashed assets are pruned by scripts/prune-assets.mjs after build.
export default defineConfig({
  plugins: [react(), tailwindcss()],
  build: {
    outDir: "../server/public",
    emptyOutDir: false,
    assetsDir: "assets",
    chunkSizeWarningLimit: 1200,
  },
  server: {
    proxy: {
      "/api": "http://127.0.0.1:8787",
      "/ws": { target: "ws://127.0.0.1:8787", ws: true },
    },
  },
});
