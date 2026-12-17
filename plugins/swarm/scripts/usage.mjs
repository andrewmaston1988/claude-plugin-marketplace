// The CLI usage text: every subcommand, its arguments, and one line on what it does.
// Single source lives in scripts/usage.txt so the JS and Rust entries cannot drift.
import { readFileSync } from "node:fs";

export const USAGE = readFileSync(new URL("./usage.txt", import.meta.url), "utf8").trimEnd();
