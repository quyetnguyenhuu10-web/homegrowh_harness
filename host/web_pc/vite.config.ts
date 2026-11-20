import { defineConfig } from "vite"

export default defineConfig({
  base: "./",
  resolve: { dedupe: ["react", "react-dom", "react/jsx-runtime", "react/jsx-dev-runtime"] },
  server: { host: "0.0.0.0", port: 5173, strictPort: true },
  preview: { host: "0.0.0.0", port: 4173 },
  build: { outDir: "dist" },
})
