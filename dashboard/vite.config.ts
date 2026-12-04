import { defineConfig, type ProxyOptions } from "vite";
import type { ClientRequest, IncomingMessage } from "node:http";
import vue from "@vitejs/plugin-vue";
import tailwindcss from "@tailwindcss/vite";
import { resolve } from "path";

const registry = "http://localhost:4999";
const devHosts = new Set(["localhost:5173", "127.0.0.1:5173", "[::1]:5173"]);
function rewriteDevOrigin(proxyReq: ClientRequest, req: IncomingMessage) {
  // Preserve the registry's same-origin boundary: never rewrite a foreign origin.
  const host = req.headers.host;
  if (host && devHosts.has(host) && req.headers.origin === `http://${host}`) {
    proxyReq.setHeader("origin", registry);
  }
}
function registryProxy(ws = false): ProxyOptions {
  return {
    target: registry,
    changeOrigin: true,
    ws,
    configure(proxy) {
      proxy.on("proxyReq", rewriteDevOrigin);
      proxy.on("proxyReqWs", rewriteDevOrigin);
    },
  };
}

// The registry serves the built dashboard under `/dashboard` (express.static),
// so production assets must be referenced from `/dashboard/` — not `/`, which
// would 404 and make the page render blank. The dev server (port 5173, with the
// proxy below) keeps base `/`.
export default defineConfig(({ command }) => ({
  base: command === "build" ? "/dashboard/" : "/",
  plugins: [vue(), tailwindcss()],
  resolve: {
    alias: {
      "/src": resolve(__dirname, "src"),
      src: resolve(__dirname, "src"),
      "@": resolve(__dirname, "src"),
    },
  },
  server: {
    port: 5173,
    strictPort: true,
    proxy: {
      "/agents": registryProxy(),
      "/health": registryProxy(),
      "/events": registryProxy(),
      "/api": registryProxy(),
      "/channel": registryProxy(),
      "/ws": registryProxy(true),
    },
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
  },
}));
