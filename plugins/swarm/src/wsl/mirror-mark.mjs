// The mark that names a mirrored run: `<dir>/.wsl-mirror.json`. It lives in its own module, with no
// project-local imports, so core readers (status) can tell a WSL mirror from a wrong path without
// loading the client.
import { readFileSync } from "node:fs";
import { join } from "node:path";

export const MIRROR_MARK = ".wsl-mirror.json";

/** The mirror record of `dir` (`{ id, files }`), or null when `dir` is not a mirror. */
export function readMirrorMark(dir) {
  try {
    return JSON.parse(readFileSync(join(dir, MIRROR_MARK), "utf8"));
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
    return { id: null, files: {} };
  }
}
