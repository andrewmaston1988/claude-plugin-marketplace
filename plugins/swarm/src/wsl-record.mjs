// A WSL run's record (`wsl.json` in its results dir): the one reader and writer every consumer uses.
// It lives in core, not `wsl/`, because core results listing reads it too.
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { writeAtomic } from "./config.mjs";

export const WSL_RECORD = "wsl.json";

export function readWslRecord(resultsDir, readFile = readFileSync) {
  const file = join(resolve(resultsDir), WSL_RECORD);
  let rec;
  try {
    rec = JSON.parse(readFile(file, "utf8"));
  } catch (err) {
    if (err.code === "ENOENT") return null;
    throw new Error(`${file} is unreadable (${err.message}) — fix or delete it`);
  }
  if (rec === null || typeof rec !== "object" || Array.isArray(rec)) throw new Error(`${file} is not a WSL record — fix or delete it`);
  return rec;
}

export function writeWslRecord(resultsDir, rec) {
  writeAtomic(join(resolve(resultsDir), WSL_RECORD), rec);
}
