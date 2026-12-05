import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { ok, equal } from "node:assert/strict";
import { isUnderRoot } from "../src/roots.mjs";

test("a Windows-spelled path compares case-insensitively on every platform", () => {
  ok(isUnderRoot("C:/Code/X/y", "c:/code"));
  ok(!isUnderRoot("C:/codex", "C:/code"));
});
test("spellings never match across", () => {
  ok(!isUnderRoot("/home/u/code/x", "C:/code"));
  ok(!isUnderRoot("C:/code/x", "/home/u/code"));
});
test("a POSIX spelling is case-sensitive off win32 and lowercased on win32", () => {
  equal(isUnderRoot("/home/u/Code", "/home/u/code"), process.platform === "win32");
});
