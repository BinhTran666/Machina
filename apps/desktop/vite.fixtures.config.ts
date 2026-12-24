import { resolve } from "node:path";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "vite";

// Dev-only component fixture explorer; never part of a production build input.
export default defineConfig({
  root: import.meta.dirname,
  base: "/",
  cacheDir: resolve(import.meta.dirname, "../../.local/fixtures/vite-cache"),
  plugins: [tailwindcss()],
  server: {
    host: "127.0.0.1",
    strictPort: false,
  },
  optimizeDeps: {
    entries: ["fixtures.html", "src/**/*.fixture.tsx"],
  },
  build: {
    outDir: resolve(import.meta.dirname, "../../.local/fixtures/build"),
    rollupOptions: {
      input: resolve(import.meta.dirname, "fixtures.html"),
    },
  },
});
