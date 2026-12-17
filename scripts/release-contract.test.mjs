// The publisher, the verifier and both fetchers must name the same five assets and the
// same repository. The shell fetchers cannot import the JS contract, so this pins their
// spelling to it; a one-sided rename fails here before it can fail verification after upload.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ASSETS, DEFAULT_REPO, EXPECTED_ASSETS, TAG_EXAMPLES, TAG_PATTERN, assetForTarget, isValidTag,
  repositoryFromRemote,
} from "./release-contract.mjs";
import { ASSETS as PUBLISHED } from "./release-swarm.mjs";
import { EXPECTED_ASSETS as VERIFIED } from "./verify-swarm-release.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (path) => readFileSync(join(ROOT, path), "utf8");

test("publisher and verifier share one asset list", () => {
  assert.equal(PUBLISHED, ASSETS, "release-swarm re-exports the shared array, never a copy");
  assert.equal(VERIFIED, EXPECTED_ASSETS, "verify-swarm-release re-exports the shared array, never a copy");
  assert.deepEqual(EXPECTED_ASSETS, ASSETS.map(([asset]) => asset));
});

test("both fetchers spell every contract asset and nothing else", () => {
  const spelled = (path) => new Set(
    [...read(path).matchAll(/swarm-[a-z0-9-]+(?:\.exe)?/g)].map((match) => match[0]),
  );
  const shAssets = spelled("plugins/swarm/bin/fetch-lib.sh");
  const psAssets = spelled("plugins/swarm/bin/fetch-lib.ps1");
  for (const asset of shAssets) assert.ok(EXPECTED_ASSETS.includes(asset), `fetch-lib.sh invents ${asset}`);
  for (const asset of psAssets) assert.ok(EXPECTED_ASSETS.includes(asset), `fetch-lib.ps1 invents ${asset}`);
  assert.deepEqual(new Set([...shAssets, ...psAssets]), new Set(EXPECTED_ASSETS),
    "the two fetchers together must select exactly the contract assets");
});

test("the build matrix builds the contract's exact target/asset pairs", () => {
  const workflow = read(".github/workflows/swarm-release.yml");
  const declared = [...workflow.matchAll(/^\s*targets:\s*(.+)$/gm)]
    .flatMap((match) => match[1].trim().split(/\s+/));
  assert.deepEqual(new Set(declared), new Set(ASSETS.map(([, target]) => target)),
    "the matrix builds exactly the contract targets");
  assert.match(workflow, /release-swarm\.mjs build --target/,
    "the matrix names each output through the release contract");
  for (const asset of EXPECTED_ASSETS) {
    assert.ok(!workflow.includes(asset), `the workflow carries its own asset name ${asset}`);
  }
});

test("assetForTarget maps each exact pair and rejects unknown targets", () => {
  for (const [asset, target] of ASSETS) {
    assert.equal(assetForTarget(target), asset, `${target} must publish ${asset}`);
  }
  assert.throws(() => assetForTarget("x86_64-unknown-freebsd"), /no release asset/);
});

test("one tag grammar and its examples govern the scripts, both fetchers and the copy code", () => {
  for (const tag of TAG_EXAMPLES.accepted) assert.ok(isValidTag(tag), `${tag} must be accepted`);
  for (const tag of TAG_EXAMPLES.rejected) {
    assert.ok(!isValidTag(tag), `${JSON.stringify(tag)} must be rejected`);
  }
  // The shell fetchers cannot import the contract and an installed plugin copy carries no
  // scripts/ directory, so each must spell the grammar exactly. The copy code's version
  // check is the same grammar, and pinning it here keeps all four spellings from drifting.
  for (const path of [
    "plugins/swarm/bin/fetch-lib.sh",
    "plugins/swarm/bin/fetch-lib.ps1",
    "plugins/swarm/src/wsl/plugin-copy.mjs",
  ]) {
    assert.ok(read(path).includes(TAG_PATTERN), `${path} must spell the contract tag grammar`);
  }
});

test("the publisher and verifier spell the contract checksum name and repository", () => {
  for (const path of ["scripts/release-swarm.mjs", "scripts/verify-swarm-release.mjs"]) {
    const source = read(path);
    assert.match(source, /SUMS_ASSET/, `${path} uses the contract checksum filename`);
    assert.doesNotMatch(source, /andrewmaston1988/, `${path} hardcodes the repository`);
  }
  assert.doesNotMatch(read("scripts/release-swarm.mjs"), /["'`]SHA256SUMS["'`]/,
    "the publisher carries no independent checksum filename");
});

test("the fetchers and the plugin manifest request the contract repository", () => {
  for (const path of ["plugins/swarm/bin/fetch-binary.sh", "plugins/swarm/bin/fetch-binary.ps1"]) {
    const text = read(path);
    const releases = [...text.matchAll(/https:\/\/github\.com\/([^/\s]+\/[^/\s]+)\/releases\/download/g)]
      .map((match) => match[1]);
    assert.ok(releases.length > 0, `${path} hardcodes no release repository`);
    for (const repo of releases) assert.equal(repo, DEFAULT_REPO, `${path} requests ${repo}`);
  }
  const plugin = JSON.parse(read("plugins/swarm/.claude-plugin/plugin.json"));
  assert.equal(repositoryFromRemote(plugin.repository), DEFAULT_REPO,
    "the plugin manifest names the repository the fetchers request");
});

test("a repository name may contain dots, in every supported URL form", () => {
  assert.equal(repositoryFromRemote("https://github.com/example/my.plugin"), "example/my.plugin");
  assert.equal(repositoryFromRemote("git@github.com:example/my.plugin.git"), "example/my.plugin");
  assert.equal(repositoryFromRemote("ssh://git@github.com:2222/example/my.plugin.git"), "example/my.plugin");
  assert.equal(repositoryFromRemote("git://github.com/example/my.plugin.git"), "example/my.plugin");
  assert.equal(repositoryFromRemote("https://gitlab.com/example/my.plugin"), null,
    "another host names no GitHub repository");
  assert.equal(repositoryFromRemote("/srv/fixture/origin.git"), null, "a local path names no repository");
});
