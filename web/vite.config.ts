import { createRequire } from "node:module";
import { defineConfig } from "vite";
import { nodePolyfills } from "vite-plugin-node-polyfills";

// MeshJS needs Buffer/process in the browser. One copy of each Mesh package:
// the off-chain library (linked from ../off-chain) and this app must share them.
const require = createRequire(import.meta.url);
const shim = (n: string) => require.resolve(`vite-plugin-node-polyfills/shims/${n}`);

const koiosProxy = Object.fromEntries(
  ["preprod", "preview"].map((n) => [
    `/koios/${n}`,
    { target: `https://${n}.koios.rest`, changeOrigin: true, rewrite: (p: string) => p.replace(`/koios/${n}`, "") },
  ]),
);

export default defineConfig({
  plugins: [nodePolyfills({ include: ["buffer", "process", "util", "stream", "crypto"] })],
  resolve: {
    // The linked off-chain library lives outside this folder, so point its
    // injected shim imports at this app's copy.
    alias: {
      "vite-plugin-node-polyfills/shims/buffer": shim("buffer"),
      "vite-plugin-node-polyfills/shims/process": shim("process"),
      "vite-plugin-node-polyfills/shims/global": shim("global"),
    },
    dedupe: [
      "@meshsdk/core",
      "@meshsdk/common",
      "@meshsdk/core-cst",
      "@meshsdk/provider",
      "@meshsdk/transaction",
      "@meshsdk/wallet",
    ],
  },
  build: { target: "es2022", chunkSizeWarningLimit: 8000 },
  optimizeDeps: { esbuildOptions: { target: "es2022" } },
  // The public Koios API leaves Access-Control-Allow-Origin off its POST
  // answers, so browsers drop them. The app calls /koios/<network>/... on its
  // own origin and this proxy (or vercel.json when hosted) forwards it.
  server: { port: 5173, proxy: koiosProxy },
  preview: { port: 4173, proxy: koiosProxy },
});
