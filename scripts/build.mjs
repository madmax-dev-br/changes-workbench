import { build } from "esbuild";
import fs from "node:fs/promises";
import "./themes.mjs";
const node = { bundle: true, platform: "node", format: "cjs", target: "node20", minify: true };
await Promise.all([
  build({ ...node, entryPoints: ["src/extension.ts"], outfile: "dist/extension.cjs", external: ["vscode"] }),
  // Tree-sitter runs in a worker started on the first navigation, never at startup.
  build({ ...node, entryPoints: ["src/host/parser-worker.ts"], outfile: "dist/parser-worker.cjs" }),
]);
await fs.mkdir("assets", { recursive: true });
for (const language of ["java", "kotlin"])
  await fs.copyFile(`node_modules/tree-sitter-wasms/out/tree-sitter-${language}.wasm`, `assets/tree-sitter-${language}.wasm`);
await fs.copyFile("node_modules/web-tree-sitter/tree-sitter.wasm", "assets/tree-sitter.wasm");
console.log("Built dist/extension.cjs, dist/parser-worker.cjs and the Tree-sitter assets");
