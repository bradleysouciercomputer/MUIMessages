import { defineConfig } from "vite";

export default defineConfig({
  base: process.env.GITHUB_ACTIONS === "true" ? "/MUIMessages/" : "/",
  build: {
    outDir: "dist",
    sourcemap: false
  }
});
