import { defineConfig } from "vite";
import { viteSingleFile } from "vite-plugin-singlefile";

// `pnpm build` writes one self-contained dist/index.html: slides, styles and
// the runner inlined, so it opens from disk. Fonts still load from Google Fonts.
export default defineConfig({
  plugins: [viteSingleFile()],
  build: {
    outDir: "dist",
    assetsInlineLimit: 100000000,
    cssCodeSplit: false,
  },
});
