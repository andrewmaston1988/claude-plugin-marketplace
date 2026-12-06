import "./helpers/isolate-home.mjs";
import { deepEqual, equal, match, ok } from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { test } from "node:test";
import { join } from "node:path";
import { isValidated, validationKey } from "../src/validated.mjs";
import { outboundRunPayload } from "../src/wsl/service.mjs";
import { createPathTranslator } from "../src/wsl/translate.mjs";
import { call, fixture, same, text } from "./helpers/wsl-exec-fixture.mjs";

test("manifest path fields and prompt paths round-trip in requester spelling", () => {
  const paths = createPathTranslator([
    { logical: "C:/repo", physical: "/srv/clones/repo", snapshot: "/srv/snapshots/repo" },
    { logical: "D:/My Code/x", physical: "/srv/clones/x" },
    { logical: "E:\\code\\z", physical: "/srv/clones/z" },
  ], { distro: "Ubuntu" });
  const share = "\\\\wsl$\\Ubuntu\\home\\alice\\report.md";
  const manifest = {
    cwd: "C:/repo/sub",
    resultsDir: share,
    tasks: [
      { cwd: "D:/My Code/x", outputDir: "E:\\code\\z\\out", prompt: "Read D:/My Code/x/src/main.mjs and [report](" + share + ")" },
      { prompt: "See 'D:/My Code/x/src/file with spaces.mjs' and https://example.com/docs." },
      { cwd: "C:/", outputDir: "C:/repo-other" },
    ],
  };

  const inbound = paths.inbound(manifest);
  equal(inbound.cwd, "/srv/snapshots/repo/sub");
  equal(inbound.resultsDir, "/home/alice/report.md");
  equal(inbound.tasks[0].cwd, "/srv/clones/x");
  equal(inbound.tasks[0].outputDir, "/srv/clones/z/out");
  equal(inbound.tasks[0].prompt, "Read /srv/clones/x/src/main.mjs and [report](/home/alice/report.md)");
  equal(inbound.tasks[1].prompt, "See '/srv/clones/x/src/file with spaces.mjs' and https://example.com/docs.");
  equal(inbound.tasks[2].cwd, "/mnt/c/");
  equal(inbound.tasks[2].outputDir, "/mnt/c/repo-other");
  deepEqual(outboundRunPayload(inbound, paths), manifest);
});

test("outbound result fields, digest, status and tree paths use requester spelling", () => {
  const paths = createPathTranslator([
    { logical: "C:/repo", physical: "/srv/clones/repo", snapshot: "/srv/snapshots/repo" },
    { logical: "D:\\My Code\\x", physical: "/srv/clones/x" },
  ], { distro: "Ubuntu" });
  const result = outboundRunPayload({
    result: { outputDir: "/srv/snapshots/repo/out", answer: "See /srv/clones/x/src/main.mjs." },
    digest: "[Report](/srv/clones/repo/report.md)",
    status: "resultsDir: /mnt/c/runs/one",
    trees: [{ repo: "/srv/clones/repo", path: "/srv/trees/leaf" }],
  }, paths);
  deepEqual(result, {
    result: { outputDir: "C:/repo/out", answer: "See D:\\My Code\\x\\src\\main.mjs." },
    digest: "[Report](C:/repo/report.md)",
    status: "resultsDir: C:/runs/one",
    trees: [{ repo: "C:/repo", path: "\\\\wsl.localhost\\Ubuntu\\srv\\trees\\leaf" }],
  });
});

test("request preparation stages parent and child manifests and translates the engine config and CLI", async () => {
  const f = fixture();
  const logical = "D:/My Code/x";
  f.repos = [{ ...f.repos[0], logical }];
  writeFileSync(f.configPath, JSON.stringify({
    allowedRoots: [f.base, "D:/My Code"],
    providers: { claude: { allowedRoots: ["D:/My Code"] } },
    notifyCmd: 'node "D:/My Code/x/notify.mjs"',
    wsl: { distro: "test", cloneRoot: "~/clones" },
  }));
  writeFileSync(join(f.logical, "m.json"), JSON.stringify({
    cwd: logical,
    tasks: [{ id: "child", manifest: ".\\child.json" }],
  }));
  writeFileSync(join(f.logical, "child.json"), JSON.stringify({
    tasks: [{ id: "leaf", cwd: logical, prompt: "Read {{args.file}} from " + logical }],
  }));

  const argv = [logical + "/m.json", "--args", JSON.stringify({ file: logical + "/src/one.js" })];
  const toLocal = (path) => {
    const slashed = path.replace(/\\/g, "/");
    return slashed.startsWith(logical) ? f.logical + slashed.slice(logical.length) : path;
  };
  let validated;
  const { code, lines } = await call(f, {
    cmd: "validate", cwd: logical, argv: [...argv, "--resolved"], stub: "",
    seams: {
      toLocal,
      spawnEngine: async ({ args, cwd, env }, emit) => {
        const read = (file) => JSON.parse(readFileSync(file, "utf8"));
        equal(env.SWARM_PATH_MAP, undefined);
        const manifest = read(args[2]);
        ok(same(manifest.cwd, cwd));
        const child = read(manifest.tasks[0].manifest);
        equal(child.tasks[0].cwd, cwd);
        match(child.tasks[0].prompt, /\{\{args\.file\}\}/);
        equal(JSON.parse(args[4]).file, join(cwd, "src", "one.js"));
        const cfg = read(env.SWARM_CONFIG);
        ok(cfg.allowedRoots.includes(cwd));
        ok(cfg.providers.claude.allowedRoots.includes(cwd));
        equal(cfg.notifyCmd, 'node "' + f.logical + '/notify.mjs"');
        emit("out", "resolved manifest:");
        for (const line of JSON.stringify({ cwd, task: { path: join(cwd, "src", "one.js") } }, null, 2).split("\n")) emit("out", line);
        return 0;
      },
    },
  });

  equal(code, 0, JSON.stringify(lines));
  const output = text(lines, "out");
  equal(output[0], "resolved manifest:");
  deepEqual(JSON.parse(output.slice(1).join("\n")), {
    cwd: logical, task: { path: logical + "/src/one.js" },
  });

  const run = await call(f, {
    cmd: "run", cwd: logical, argv, stub: "",
    seams: {
      toLocal,
      spawnEngine: async ({ args }) => {
        const contents = JSON.parse(readFileSync(args[2], "utf8"));
        validated = isValidated(validationKey([args[2], contents.tasks[0].manifest], JSON.parse(args[4])));
        return 0;
      },
    },
  });
  equal(run.code, 0, JSON.stringify(run.lines));
  equal(validated, true);
});
