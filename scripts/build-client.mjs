// Bundles the Board_UI (client/main.ts) into public/app.js. Wrangler serves public/ as static assets but does not
// bundle them, so this runs before `wrangler dev` and `wrangler deploy`.

import { build } from "esbuild";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));

await build({
  absWorkingDir: root,
  entryPoints: ["client/main.ts"],
  outfile: "public/app.js",
  tsconfig: "tsconfig.client.json",
  bundle: true,
  format: "esm",
  platform: "browser",
  target: "es2022",
  minify: true,
  keepNames: true,
  sourcemap: false,
  legalComments: "none",
  logLevel: "info",
});
