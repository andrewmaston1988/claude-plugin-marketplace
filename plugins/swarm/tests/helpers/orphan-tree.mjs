// A process tree whose middle node exits, as a leaf's tool shell does: a -> b -> c -> e,
// then b exits and orphans c and e. Each role records its pid in <dir>/<role>.pid. Run as
// `node orphan-tree.mjs <role> <dir> [stay]`. `a` exits once the tree is up unless `stay`.
// With a `gated` file in <dir>, a and b also wait for a `release` file, so a pin can sample the live tree.
// Every role ends itself after a minute, so a failed pin cannot leave a stray for long.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [role, dir, flag] = process.argv.slice(2);
writeFileSync(join(dir, `${role}.pid`), String(process.pid));
const NEXT = { a: "b", b: "c", c: "e" };
const gated = existsSync(join(dir, "gated"));
const ready = () => existsSync(join(dir, "e.pid")) && (!gated || existsSync(join(dir, "release")));
const hold = () => setTimeout(() => process.exit(0), 60_000);

if (NEXT[role]) {
  const work = join(dir, "work");
  mkdirSync(work, { recursive: true });
  spawn(process.execPath, [import.meta.filename, NEXT[role], dir], { cwd: role === "b" ? work : undefined, stdio: "ignore", windowsHide: true,
    // libuv puts a non-detached child in a job that dies with its parent, which would
    // reap the orphans for us; a shell that outlives nothing is what the pin models.
    detached: process.platform === "win32" && role !== "a" }).unref();
}
if (role === "b") {
  // exit once the grandchild is up, so c is parented by a dead process
  const t = setInterval(() => { if (ready()) process.exit(0); }, 20);
  setTimeout(() => clearInterval(t), 30_000);
} else if (role === "a" && flag !== "stay") {
  const t = setInterval(() => { if (ready()) process.exit(0); }, 20);
  setTimeout(() => clearInterval(t), 30_000);
} else hold();
