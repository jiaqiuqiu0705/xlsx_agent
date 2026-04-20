import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  define: {
    'process.env.NODE_ENV': JSON.stringify('production'),
    'process.env': {},
    'process.versions': JSON.stringify({}),
    'process.version': JSON.stringify(''),
    'process.type': JSON.stringify(''),
    'process.platform': JSON.stringify(''),
  },
  build: {
    outDir: "web/preview-dist",
    emptyOutDir: false,
    lib: {
      entry: "web/preview-src/main.tsx",
      name: "PreviewPanel",
      formats: ["iife"],
      fileName: () => "preview-panel.js",
    },
    rollupOptions: {
      output: {
        assetFileNames: "preview-panel.[ext]",
      },
    },
  },
});
