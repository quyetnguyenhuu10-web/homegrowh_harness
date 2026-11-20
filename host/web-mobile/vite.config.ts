import { defineConfig } from "vite"

export default defineConfig({
  base: "./",
  resolve: { dedupe: ["react", "react-dom", "react/jsx-runtime", "react/jsx-dev-runtime"] },
  server: { host: "127.0.0.1", port: 5174, strictPort: true },
  preview: { host: "127.0.0.1", port: 4174 },
  build: { outDir: "dist" },
})
