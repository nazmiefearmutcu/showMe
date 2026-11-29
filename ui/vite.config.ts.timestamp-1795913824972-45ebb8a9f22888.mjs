// vite.config.ts
import { defineConfig } from "file:///C:/Users/Kullan%C4%B1c%C4%B1/showme/node_modules/vitest/dist/config.js";
import react from "file:///C:/Users/Kullan%C4%B1c%C4%B1/showme/node_modules/@vitejs/plugin-react/dist/index.js";
import csp from "file:///C:/Users/Kullan%C4%B1c%C4%B1/showme/node_modules/vite-plugin-csp-guard/dist/index.esm.js";
import path from "node:path";
import { fileURLToPath } from "node:url";
var __vite_injected_original_import_meta_url = "file:///D:/showme-parity/lead/ui/vite.config.ts";
var host = process.env.TAURI_DEV_HOST;
var __dirname = path.dirname(fileURLToPath(__vite_injected_original_import_meta_url));
function manualChunks(id) {
  if (id.includes("/node_modules/react") || id.includes("/node_modules/scheduler")) {
    return "vendor-react";
  }
  if (id.includes("/node_modules/@tauri-apps/")) {
    return "vendor-tauri";
  }
  if (id.includes("/node_modules/lightweight-charts/")) {
    return "vendor-charts";
  }
  if (id.includes("/node_modules/")) {
    return "vendor";
  }
  if (id.includes("/src/functions/")) {
    return `fn-${path.basename(id).replace(/\.(tsx?|jsx?)$/, "")}`;
  }
  if (id.includes("/src/panes/")) {
    return `pane-${path.basename(id).replace(/\.(tsx?|jsx?)$/, "")}`;
  }
  return void 0;
}
var vite_config_default = defineConfig({
  // Round-4A CSP wire-up — the csp plugin emits a per-build nonce, injects it
  // into `<style>` blocks, and ships a Content-Security-Policy meta tag. The
  // Tauri sibling reads the meta tag at startup so the runtime policy stays
  // in sync with what the build was hashed against. See ui/CSP.md.
  plugins: [
    react(),
    csp({
      algorithm: "sha256",
      dev: {
        run: false
      },
      policy: {
        "default-src": ["'self'"],
        "img-src": ["'self'", "data:", "blob:"],
        "style-src": ["'self'"],
        "script-src": ["'self'"],
        "connect-src": ["'self'", "ws:", "wss:", "http://localhost:*", "http://127.0.0.1:*"],
        "font-src": ["'self'", "data:"]
      }
    })
  ],
  clearScreen: false,
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "src")
    }
  },
  server: {
    port: 5173,
    strictPort: true,
    host: host || false,
    hmr: host ? { protocol: "ws", host, port: 5174 } : void 0,
    watch: { ignored: ["**/tauri/target/**", "**/tauri/binaries/**"] }
  },
  envPrefix: ["VITE_", "TAURI_ENV_*"],
  build: {
    target: process.env.TAURI_ENV_PLATFORM === "windows" ? "chrome105" : "safari15",
    minify: !process.env.TAURI_ENV_DEBUG ? "esbuild" : false,
    sourcemap: !!process.env.TAURI_ENV_DEBUG,
    rollupOptions: {
      output: {
        manualChunks
      }
    }
  },
  test: {
    environment: "jsdom",
    globals: true,
    setupFiles: ["./src/test/setup.ts"],
    include: ["src/**/*.{test,spec}.{ts,tsx}"],
    // Agent J 2026-05-23: coverage tooling. `enabled` defaults to false
    // so the bare `npm run test` flow stays fast. CI invokes
    // `npm run test:coverage` which sets `--coverage` and flips this on.
    coverage: {
      provider: "v8",
      enabled: false,
      reporter: ["text", "html", "lcov"],
      reportsDirectory: "./coverage",
      include: ["src/**/*.{ts,tsx}"],
      exclude: [
        "src/**/*.{test,spec}.{ts,tsx}",
        "src/**/*.d.ts",
        "src/test/**",
        "src/main.tsx",
        "src/vite-env.d.ts"
      ],
      // Agent J 2026-05-23: thresholds calibrated to the *current* tree
      // (38 of 53 native panes have no vitest, so global line coverage
      // sits in the high 20s). Gates start at -5% from observed to fail
      // on regressions while still letting today's tree pass. Raise as
      // pane smoke coverage lands.
      // Observed at landing: lines 29.47% / functions 45.99% / branches 75.06% / statements 29.47%.
      thresholds: {
        lines: 25,
        functions: 40,
        branches: 60,
        statements: 25
      }
    }
  }
});
export {
  vite_config_default as default
};
//# sourceMappingURL=data:application/json;base64,ewogICJ2ZXJzaW9uIjogMywKICAic291cmNlcyI6IFsidml0ZS5jb25maWcudHMiXSwKICAic291cmNlc0NvbnRlbnQiOiBbImNvbnN0IF9fdml0ZV9pbmplY3RlZF9vcmlnaW5hbF9kaXJuYW1lID0gXCJEOlxcXFxzaG93bWUtcGFyaXR5XFxcXGxlYWRcXFxcdWlcIjtjb25zdCBfX3ZpdGVfaW5qZWN0ZWRfb3JpZ2luYWxfZmlsZW5hbWUgPSBcIkQ6XFxcXHNob3dtZS1wYXJpdHlcXFxcbGVhZFxcXFx1aVxcXFx2aXRlLmNvbmZpZy50c1wiO2NvbnN0IF9fdml0ZV9pbmplY3RlZF9vcmlnaW5hbF9pbXBvcnRfbWV0YV91cmwgPSBcImZpbGU6Ly8vRDovc2hvd21lLXBhcml0eS9sZWFkL3VpL3ZpdGUuY29uZmlnLnRzXCI7Ly8vIDxyZWZlcmVuY2UgdHlwZXM9XCJ2aXRlc3RcIiAvPlxyXG5pbXBvcnQgeyBkZWZpbmVDb25maWcgfSBmcm9tIFwidml0ZXN0L2NvbmZpZ1wiO1xyXG5pbXBvcnQgcmVhY3QgZnJvbSBcIkB2aXRlanMvcGx1Z2luLXJlYWN0XCI7XHJcbmltcG9ydCBjc3AgZnJvbSBcInZpdGUtcGx1Z2luLWNzcC1ndWFyZFwiO1xyXG5pbXBvcnQgcGF0aCBmcm9tIFwibm9kZTpwYXRoXCI7XHJcbmltcG9ydCB7IGZpbGVVUkxUb1BhdGggfSBmcm9tIFwibm9kZTp1cmxcIjtcclxuXHJcbi8vIFRhdXJpIGV4cG9zZXMgc3BlY2lmaWMgZW52IGhvb2tzOyBzZWUgaHR0cHM6Ly90YXVyaS5hcHAvdjIvcmVmZXJlbmNlL2NvbmZpZy8uXHJcbmNvbnN0IGhvc3QgPSBwcm9jZXNzLmVudi5UQVVSSV9ERVZfSE9TVDtcclxuY29uc3QgX19kaXJuYW1lID0gcGF0aC5kaXJuYW1lKGZpbGVVUkxUb1BhdGgoaW1wb3J0Lm1ldGEudXJsKSk7XHJcblxyXG5mdW5jdGlvbiBtYW51YWxDaHVua3MoaWQ6IHN0cmluZyk6IHN0cmluZyB8IHVuZGVmaW5lZCB7XHJcbiAgaWYgKGlkLmluY2x1ZGVzKFwiL25vZGVfbW9kdWxlcy9yZWFjdFwiKSB8fCBpZC5pbmNsdWRlcyhcIi9ub2RlX21vZHVsZXMvc2NoZWR1bGVyXCIpKSB7XHJcbiAgICByZXR1cm4gXCJ2ZW5kb3ItcmVhY3RcIjtcclxuICB9XHJcbiAgaWYgKGlkLmluY2x1ZGVzKFwiL25vZGVfbW9kdWxlcy9AdGF1cmktYXBwcy9cIikpIHtcclxuICAgIHJldHVybiBcInZlbmRvci10YXVyaVwiO1xyXG4gIH1cclxuICBpZiAoaWQuaW5jbHVkZXMoXCIvbm9kZV9tb2R1bGVzL2xpZ2h0d2VpZ2h0LWNoYXJ0cy9cIikpIHtcclxuICAgIHJldHVybiBcInZlbmRvci1jaGFydHNcIjtcclxuICB9XHJcbiAgaWYgKGlkLmluY2x1ZGVzKFwiL25vZGVfbW9kdWxlcy9cIikpIHtcclxuICAgIHJldHVybiBcInZlbmRvclwiO1xyXG4gIH1cclxuICBpZiAoaWQuaW5jbHVkZXMoXCIvc3JjL2Z1bmN0aW9ucy9cIikpIHtcclxuICAgIHJldHVybiBgZm4tJHtwYXRoLmJhc2VuYW1lKGlkKS5yZXBsYWNlKC9cXC4odHN4P3xqc3g/KSQvLCBcIlwiKX1gO1xyXG4gIH1cclxuICBpZiAoaWQuaW5jbHVkZXMoXCIvc3JjL3BhbmVzL1wiKSkge1xyXG4gICAgcmV0dXJuIGBwYW5lLSR7cGF0aC5iYXNlbmFtZShpZCkucmVwbGFjZSgvXFwuKHRzeD98anN4PykkLywgXCJcIil9YDtcclxuICB9XHJcbiAgcmV0dXJuIHVuZGVmaW5lZDtcclxufVxyXG5cclxuZXhwb3J0IGRlZmF1bHQgZGVmaW5lQ29uZmlnKHtcclxuICAvLyBSb3VuZC00QSBDU1Agd2lyZS11cCBcdTIwMTQgdGhlIGNzcCBwbHVnaW4gZW1pdHMgYSBwZXItYnVpbGQgbm9uY2UsIGluamVjdHMgaXRcclxuICAvLyBpbnRvIGA8c3R5bGU+YCBibG9ja3MsIGFuZCBzaGlwcyBhIENvbnRlbnQtU2VjdXJpdHktUG9saWN5IG1ldGEgdGFnLiBUaGVcclxuICAvLyBUYXVyaSBzaWJsaW5nIHJlYWRzIHRoZSBtZXRhIHRhZyBhdCBzdGFydHVwIHNvIHRoZSBydW50aW1lIHBvbGljeSBzdGF5c1xyXG4gIC8vIGluIHN5bmMgd2l0aCB3aGF0IHRoZSBidWlsZCB3YXMgaGFzaGVkIGFnYWluc3QuIFNlZSB1aS9DU1AubWQuXHJcbiAgcGx1Z2luczogW1xyXG4gICAgcmVhY3QoKSxcclxuICAgIGNzcCh7XHJcbiAgICAgIGFsZ29yaXRobTogXCJzaGEyNTZcIixcclxuICAgICAgZGV2OiB7XHJcbiAgICAgICAgcnVuOiBmYWxzZSxcclxuICAgICAgfSxcclxuICAgICAgcG9saWN5OiB7XHJcbiAgICAgICAgXCJkZWZhdWx0LXNyY1wiOiBbXCInc2VsZidcIl0sXHJcbiAgICAgICAgXCJpbWctc3JjXCI6IFtcIidzZWxmJ1wiLCBcImRhdGE6XCIsIFwiYmxvYjpcIl0sXHJcbiAgICAgICAgXCJzdHlsZS1zcmNcIjogW1wiJ3NlbGYnXCJdLFxyXG4gICAgICAgIFwic2NyaXB0LXNyY1wiOiBbXCInc2VsZidcIl0sXHJcbiAgICAgICAgXCJjb25uZWN0LXNyY1wiOiBbXCInc2VsZidcIiwgXCJ3czpcIiwgXCJ3c3M6XCIsIFwiaHR0cDovL2xvY2FsaG9zdDoqXCIsIFwiaHR0cDovLzEyNy4wLjAuMToqXCJdLFxyXG4gICAgICAgIFwiZm9udC1zcmNcIjogW1wiJ3NlbGYnXCIsIFwiZGF0YTpcIl0sXHJcbiAgICAgIH0sXHJcbiAgICB9KSxcclxuICBdLFxyXG4gIGNsZWFyU2NyZWVuOiBmYWxzZSxcclxuICByZXNvbHZlOiB7XHJcbiAgICBhbGlhczoge1xyXG4gICAgICBcIkBcIjogcGF0aC5yZXNvbHZlKF9fZGlybmFtZSwgXCJzcmNcIiksXHJcbiAgICB9LFxyXG4gIH0sXHJcbiAgc2VydmVyOiB7XHJcbiAgICBwb3J0OiA1MTczLFxyXG4gICAgc3RyaWN0UG9ydDogdHJ1ZSxcclxuICAgIGhvc3Q6IGhvc3QgfHwgZmFsc2UsXHJcbiAgICBobXI6IGhvc3RcclxuICAgICAgPyB7IHByb3RvY29sOiBcIndzXCIsIGhvc3QsIHBvcnQ6IDUxNzQgfVxyXG4gICAgICA6IHVuZGVmaW5lZCxcclxuICAgIHdhdGNoOiB7IGlnbm9yZWQ6IFtcIioqL3RhdXJpL3RhcmdldC8qKlwiLCBcIioqL3RhdXJpL2JpbmFyaWVzLyoqXCJdIH0sXHJcbiAgfSxcclxuICBlbnZQcmVmaXg6IFtcIlZJVEVfXCIsIFwiVEFVUklfRU5WXypcIl0sXHJcbiAgYnVpbGQ6IHtcclxuICAgIHRhcmdldDogcHJvY2Vzcy5lbnYuVEFVUklfRU5WX1BMQVRGT1JNID09PSBcIndpbmRvd3NcIiA/IFwiY2hyb21lMTA1XCIgOiBcInNhZmFyaTE1XCIsXHJcbiAgICBtaW5pZnk6ICFwcm9jZXNzLmVudi5UQVVSSV9FTlZfREVCVUcgPyBcImVzYnVpbGRcIiA6IGZhbHNlLFxyXG4gICAgc291cmNlbWFwOiAhIXByb2Nlc3MuZW52LlRBVVJJX0VOVl9ERUJVRyxcclxuICAgIHJvbGx1cE9wdGlvbnM6IHtcclxuICAgICAgb3V0cHV0OiB7XHJcbiAgICAgICAgbWFudWFsQ2h1bmtzLFxyXG4gICAgICB9LFxyXG4gICAgfSxcclxuICB9LFxyXG4gIHRlc3Q6IHtcclxuICAgIGVudmlyb25tZW50OiBcImpzZG9tXCIsXHJcbiAgICBnbG9iYWxzOiB0cnVlLFxyXG4gICAgc2V0dXBGaWxlczogW1wiLi9zcmMvdGVzdC9zZXR1cC50c1wiXSxcclxuICAgIGluY2x1ZGU6IFtcInNyYy8qKi8qLnt0ZXN0LHNwZWN9Lnt0cyx0c3h9XCJdLFxyXG4gICAgLy8gQWdlbnQgSiAyMDI2LTA1LTIzOiBjb3ZlcmFnZSB0b29saW5nLiBgZW5hYmxlZGAgZGVmYXVsdHMgdG8gZmFsc2VcclxuICAgIC8vIHNvIHRoZSBiYXJlIGBucG0gcnVuIHRlc3RgIGZsb3cgc3RheXMgZmFzdC4gQ0kgaW52b2tlc1xyXG4gICAgLy8gYG5wbSBydW4gdGVzdDpjb3ZlcmFnZWAgd2hpY2ggc2V0cyBgLS1jb3ZlcmFnZWAgYW5kIGZsaXBzIHRoaXMgb24uXHJcbiAgICBjb3ZlcmFnZToge1xyXG4gICAgICBwcm92aWRlcjogXCJ2OFwiLFxyXG4gICAgICBlbmFibGVkOiBmYWxzZSxcclxuICAgICAgcmVwb3J0ZXI6IFtcInRleHRcIiwgXCJodG1sXCIsIFwibGNvdlwiXSxcclxuICAgICAgcmVwb3J0c0RpcmVjdG9yeTogXCIuL2NvdmVyYWdlXCIsXHJcbiAgICAgIGluY2x1ZGU6IFtcInNyYy8qKi8qLnt0cyx0c3h9XCJdLFxyXG4gICAgICBleGNsdWRlOiBbXHJcbiAgICAgICAgXCJzcmMvKiovKi57dGVzdCxzcGVjfS57dHMsdHN4fVwiLFxyXG4gICAgICAgIFwic3JjLyoqLyouZC50c1wiLFxyXG4gICAgICAgIFwic3JjL3Rlc3QvKipcIixcclxuICAgICAgICBcInNyYy9tYWluLnRzeFwiLFxyXG4gICAgICAgIFwic3JjL3ZpdGUtZW52LmQudHNcIixcclxuICAgICAgXSxcclxuICAgICAgLy8gQWdlbnQgSiAyMDI2LTA1LTIzOiB0aHJlc2hvbGRzIGNhbGlicmF0ZWQgdG8gdGhlICpjdXJyZW50KiB0cmVlXHJcbiAgICAgIC8vICgzOCBvZiA1MyBuYXRpdmUgcGFuZXMgaGF2ZSBubyB2aXRlc3QsIHNvIGdsb2JhbCBsaW5lIGNvdmVyYWdlXHJcbiAgICAgIC8vIHNpdHMgaW4gdGhlIGhpZ2ggMjBzKS4gR2F0ZXMgc3RhcnQgYXQgLTUlIGZyb20gb2JzZXJ2ZWQgdG8gZmFpbFxyXG4gICAgICAvLyBvbiByZWdyZXNzaW9ucyB3aGlsZSBzdGlsbCBsZXR0aW5nIHRvZGF5J3MgdHJlZSBwYXNzLiBSYWlzZSBhc1xyXG4gICAgICAvLyBwYW5lIHNtb2tlIGNvdmVyYWdlIGxhbmRzLlxyXG4gICAgICAvLyBPYnNlcnZlZCBhdCBsYW5kaW5nOiBsaW5lcyAyOS40NyUgLyBmdW5jdGlvbnMgNDUuOTklIC8gYnJhbmNoZXMgNzUuMDYlIC8gc3RhdGVtZW50cyAyOS40NyUuXHJcbiAgICAgIHRocmVzaG9sZHM6IHtcclxuICAgICAgICBsaW5lczogMjUsXHJcbiAgICAgICAgZnVuY3Rpb25zOiA0MCxcclxuICAgICAgICBicmFuY2hlczogNjAsXHJcbiAgICAgICAgc3RhdGVtZW50czogMjUsXHJcbiAgICAgIH0sXHJcbiAgICB9LFxyXG4gIH0sXHJcbn0pO1xyXG4iXSwKICAibWFwcGluZ3MiOiAiO0FBQ0EsU0FBUyxvQkFBb0I7QUFDN0IsT0FBTyxXQUFXO0FBQ2xCLE9BQU8sU0FBUztBQUNoQixPQUFPLFVBQVU7QUFDakIsU0FBUyxxQkFBcUI7QUFMaUksSUFBTSwyQ0FBMkM7QUFRaE4sSUFBTSxPQUFPLFFBQVEsSUFBSTtBQUN6QixJQUFNLFlBQVksS0FBSyxRQUFRLGNBQWMsd0NBQWUsQ0FBQztBQUU3RCxTQUFTLGFBQWEsSUFBZ0M7QUFDcEQsTUFBSSxHQUFHLFNBQVMscUJBQXFCLEtBQUssR0FBRyxTQUFTLHlCQUF5QixHQUFHO0FBQ2hGLFdBQU87QUFBQSxFQUNUO0FBQ0EsTUFBSSxHQUFHLFNBQVMsNEJBQTRCLEdBQUc7QUFDN0MsV0FBTztBQUFBLEVBQ1Q7QUFDQSxNQUFJLEdBQUcsU0FBUyxtQ0FBbUMsR0FBRztBQUNwRCxXQUFPO0FBQUEsRUFDVDtBQUNBLE1BQUksR0FBRyxTQUFTLGdCQUFnQixHQUFHO0FBQ2pDLFdBQU87QUFBQSxFQUNUO0FBQ0EsTUFBSSxHQUFHLFNBQVMsaUJBQWlCLEdBQUc7QUFDbEMsV0FBTyxNQUFNLEtBQUssU0FBUyxFQUFFLEVBQUUsUUFBUSxrQkFBa0IsRUFBRSxDQUFDO0FBQUEsRUFDOUQ7QUFDQSxNQUFJLEdBQUcsU0FBUyxhQUFhLEdBQUc7QUFDOUIsV0FBTyxRQUFRLEtBQUssU0FBUyxFQUFFLEVBQUUsUUFBUSxrQkFBa0IsRUFBRSxDQUFDO0FBQUEsRUFDaEU7QUFDQSxTQUFPO0FBQ1Q7QUFFQSxJQUFPLHNCQUFRLGFBQWE7QUFBQTtBQUFBO0FBQUE7QUFBQTtBQUFBLEVBSzFCLFNBQVM7QUFBQSxJQUNQLE1BQU07QUFBQSxJQUNOLElBQUk7QUFBQSxNQUNGLFdBQVc7QUFBQSxNQUNYLEtBQUs7QUFBQSxRQUNILEtBQUs7QUFBQSxNQUNQO0FBQUEsTUFDQSxRQUFRO0FBQUEsUUFDTixlQUFlLENBQUMsUUFBUTtBQUFBLFFBQ3hCLFdBQVcsQ0FBQyxVQUFVLFNBQVMsT0FBTztBQUFBLFFBQ3RDLGFBQWEsQ0FBQyxRQUFRO0FBQUEsUUFDdEIsY0FBYyxDQUFDLFFBQVE7QUFBQSxRQUN2QixlQUFlLENBQUMsVUFBVSxPQUFPLFFBQVEsc0JBQXNCLG9CQUFvQjtBQUFBLFFBQ25GLFlBQVksQ0FBQyxVQUFVLE9BQU87QUFBQSxNQUNoQztBQUFBLElBQ0YsQ0FBQztBQUFBLEVBQ0g7QUFBQSxFQUNBLGFBQWE7QUFBQSxFQUNiLFNBQVM7QUFBQSxJQUNQLE9BQU87QUFBQSxNQUNMLEtBQUssS0FBSyxRQUFRLFdBQVcsS0FBSztBQUFBLElBQ3BDO0FBQUEsRUFDRjtBQUFBLEVBQ0EsUUFBUTtBQUFBLElBQ04sTUFBTTtBQUFBLElBQ04sWUFBWTtBQUFBLElBQ1osTUFBTSxRQUFRO0FBQUEsSUFDZCxLQUFLLE9BQ0QsRUFBRSxVQUFVLE1BQU0sTUFBTSxNQUFNLEtBQUssSUFDbkM7QUFBQSxJQUNKLE9BQU8sRUFBRSxTQUFTLENBQUMsc0JBQXNCLHNCQUFzQixFQUFFO0FBQUEsRUFDbkU7QUFBQSxFQUNBLFdBQVcsQ0FBQyxTQUFTLGFBQWE7QUFBQSxFQUNsQyxPQUFPO0FBQUEsSUFDTCxRQUFRLFFBQVEsSUFBSSx1QkFBdUIsWUFBWSxjQUFjO0FBQUEsSUFDckUsUUFBUSxDQUFDLFFBQVEsSUFBSSxrQkFBa0IsWUFBWTtBQUFBLElBQ25ELFdBQVcsQ0FBQyxDQUFDLFFBQVEsSUFBSTtBQUFBLElBQ3pCLGVBQWU7QUFBQSxNQUNiLFFBQVE7QUFBQSxRQUNOO0FBQUEsTUFDRjtBQUFBLElBQ0Y7QUFBQSxFQUNGO0FBQUEsRUFDQSxNQUFNO0FBQUEsSUFDSixhQUFhO0FBQUEsSUFDYixTQUFTO0FBQUEsSUFDVCxZQUFZLENBQUMscUJBQXFCO0FBQUEsSUFDbEMsU0FBUyxDQUFDLCtCQUErQjtBQUFBO0FBQUE7QUFBQTtBQUFBLElBSXpDLFVBQVU7QUFBQSxNQUNSLFVBQVU7QUFBQSxNQUNWLFNBQVM7QUFBQSxNQUNULFVBQVUsQ0FBQyxRQUFRLFFBQVEsTUFBTTtBQUFBLE1BQ2pDLGtCQUFrQjtBQUFBLE1BQ2xCLFNBQVMsQ0FBQyxtQkFBbUI7QUFBQSxNQUM3QixTQUFTO0FBQUEsUUFDUDtBQUFBLFFBQ0E7QUFBQSxRQUNBO0FBQUEsUUFDQTtBQUFBLFFBQ0E7QUFBQSxNQUNGO0FBQUE7QUFBQTtBQUFBO0FBQUE7QUFBQTtBQUFBO0FBQUEsTUFPQSxZQUFZO0FBQUEsUUFDVixPQUFPO0FBQUEsUUFDUCxXQUFXO0FBQUEsUUFDWCxVQUFVO0FBQUEsUUFDVixZQUFZO0FBQUEsTUFDZDtBQUFBLElBQ0Y7QUFBQSxFQUNGO0FBQ0YsQ0FBQzsiLAogICJuYW1lcyI6IFtdCn0K
