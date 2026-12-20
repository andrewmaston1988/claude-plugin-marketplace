// Gate a production build on the web/dist contract: the shell sentinel and
// emitted JS/CSS bundle files. `.built` is written last so its presence means
// every check passed.
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const webRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const dist = join(webRoot, "dist");
const marker = join(dist, ".built");
const SENTINEL = '<meta name="swarm-web-build" content="angular-spa">';

const failures = [];
rmSync(marker, { force: true });

const indexPath = join(dist, "index.html");
if (!existsSync(indexPath)) {
  failures.push("missing dist/index.html — the build did not emit the shell");
} else {
  const html = readFileSync(indexPath, "utf8");
  if (!html.includes(SENTINEL)) {
    failures.push(`dist/index.html is missing the build sentinel ${SENTINEL}`);
  }
}

const files = existsSync(dist) ? readdirSync(dist) : [];
const hashedJs = files.some((f) => /-[A-Za-z0-9_-]{8}\.js$/.test(f));
const hashedCss = files.some((f) => /-[A-Za-z0-9_-]{8}\.css$/.test(f));
if (!hashedJs) {
  failures.push("dist/ contains no content-hashed .js bundle (build with production configuration)");
}
if (!hashedCss) {
  failures.push("dist/ contains no content-hashed .css bundle (build with production configuration)");
}

if (failures.length > 0) {
  for (const failure of failures) console.error(`check-dist: ${failure}`);
  console.error("check-dist: no .built marker written");
  process.exitCode = 1;
} else {
  const builtAt = Math.floor(Date.now() / 1000);
  writeFileSync(marker, `${JSON.stringify({ built_at: builtAt }, null, 2)}\n`);
  console.log(`check-dist: web/dist is a complete build (.built written at ${builtAt})`);
}
