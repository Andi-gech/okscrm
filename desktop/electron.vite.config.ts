import { defineConfig, externalizeDepsPlugin } from "electron-vite";
import react from "@vitejs/plugin-react";
import { resolve } from "node:path";

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin()],
    build: {
      rollupOptions: {
        input: {
          index: resolve(__dirname, "electron/main.ts")
        }
      }
    }
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
    build: {
      rollupOptions: {
        input: {
          index: resolve(__dirname, "electron/preload.ts"),
          telegram: resolve(__dirname, "electron/preload-telegram.ts")
        },
        output: {
          format: "cjs",
          entryFileNames: "[name].cjs"
        }
      }
    }
  },
  renderer: {
    root: ".",
    resolve: { alias: { "@": resolve(__dirname, "src") } },
    plugins: [react()],
    // Keep the dev renderer on the origin the API trusts. Without strictPort,
    // Vite silently moves to 5174+ when an old instance is still running and
    // every API request then fails with "Failed to fetch" (CORS).
    server: {
      port: 5173,
      strictPort: true,
      // Never watch build output. electron-builder writes hundreds of MB into
      // release/ (and out/ is electron-vite's own output); watching them makes
      // Vite crash with EBUSY when a packaged DLL is locked during a build.
      watch: {
        ignored: ["**/release/**", "**/out/**", "**/dist/**", "**/.icon-ico/**", "**/__msi-x64/**"]
      }
    },
    build: {
      rollupOptions: {
        input: {
          index: resolve(__dirname, "index.html")
        }
      }
    }
  }
});
