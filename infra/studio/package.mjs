import { build } from "esbuild";
import { mkdir, copyFile, cp } from "node:fs/promises";
const dir = "infra/studio/dist";
await mkdir(dir, { recursive: true });
await build({
  entryPoints: ["src/studio/worker.mjs"],
  outfile: dir + "/index.cjs",
  platform: "node",
  format: "cjs",
  bundle: true,
  target: "node24",
  minify: true,
  define: { "import.meta.url": "bundleUrl" },
  banner: {
    js: "const bundleUrl = require('node:url').pathToFileURL(__filename).href;",
  },
});
await copyFile(
  "node_modules/@fontsource/noto-sans/files/noto-sans-latin-400-normal.woff2",
  dir + "/regular.woff2",
);
await cp("node_modules/pdfkit/js/data", dir + "/data", { recursive: true });

await copyFile("node_modules/unicode-properties/data.trie", dir + "/data.trie");
