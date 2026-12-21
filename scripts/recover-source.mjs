// Recovers src/ from the sourcesContent of antigravity-usage@0.2.9's dist/index.js.map.
// Usage: node scripts/recover-source.mjs <path-to-index.js.map> [outDir=src]
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, normalize, resolve } from "node:path";

const [mapPath, outDir = "src"] = process.argv.slice(2);
if (!mapPath) {
  console.error("usage: recover-source.mjs <index.js.map> [outDir]");
  process.exit(1);
}
const map = JSON.parse(readFileSync(mapPath, "utf8"));
const root = resolve(outDir);
let n = 0;
map.sources.forEach((source, i) => {
  const content = map.sourcesContent?.[i];
  if (content == null) return;
  // sources look like "../src/core/logger.ts"; keep the part after "src/".
  const rel = normalize(source).replace(/^(\.\.\/)*src\//, "");
  const dest = join(root, rel);
  if (!dest.startsWith(root + "/")) throw new Error(`unsafe path: ${source}`);
  mkdirSync(dirname(dest), { recursive: true });
  writeFileSync(dest, content);
  n++;
});
console.log(`wrote ${n} files to ${outDir}`);
