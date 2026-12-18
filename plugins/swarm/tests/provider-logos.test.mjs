import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import vm from "node:vm";
import { logosScript } from "./helpers/serve-rust-bridge.mjs";

const dir = new URL("../src/serve/logos/", import.meta.url);
const hashes = { ollama: "4305f4ae1db553f1cc7d5bf19ab4e2cb1a074b65082ba9749275e2b884f5fb3b", claude: "1845ffc14c53430ac091f29d96be240b0b92e7510db5174cd713e6b2c1ac05e1", codex: "f7fa9205c0b3d0e5dfb9d09496a917d0b3ea543acd3fb3b5499ef48cfe6775ce" };
const originals = Object.fromEntries(Object.keys(hashes).map((name) => [name, readFileSync(new URL(`${name}.svg`, dir), "utf8")]));
function loadLogos() {
  const context = { window: {} };
  vm.createContext(context);
  vm.runInContext(logosScript(), context);
  return context.window.swarmLogos;
}

test("provider logo files match the pinned artwork hashes", () => {
  for (const [name, expected] of Object.entries(hashes)) assert.equal(createHash("sha256").update(originals[name], "utf8").digest("hex"), expected, name);
});

test("logos script runs in a VM and embeds the stored marks", () => {
  const script = logosScript();
  assert.ok(loadLogos().providerLogo);
  assert.ok(script.includes(JSON.stringify({
    claude: originals.claude,
    codex: originals.codex,
    ollama: originals.ollama,
    cursor: readFileSync(new URL("cursor.svg", dir), "utf8"),
    antigravity: readFileSync(new URL("antigravity.svg", dir), "utf8"),
  })));
});

test("Cursor chip preserves the scaled eight facets and disc", () => {
  const svg = readFileSync(new URL("cursor.svg", dir), "utf8");
  const facets = [...svg.matchAll(/<path d="([^"]+)" fill="([^"]+)"\/>/g)];
  assert.deepEqual(facets.map((m) => [m[1], m[2]]), [
    ["M128 38 50 83 128 83Z", "#454545"], ["M128 38 206 83 128 83Z", "#606060"],
    ["M50 83 50 173 128 128Z", "#575757"], ["M50 173 128 218 128 128Z", "#999999"],
    ["M206 83 206 173 167 150Z", "#4c4c4c"], ["M206 173 128 218 167 150Z", "#777777"],
    ["M50 83 206 83 128 128Z", "#eeeeee"], ["M128 128 206 83 128 218Z", "#c6c6c6"],
  ]);
  assert.doesNotMatch(svg, /<circle|fill="#(?:000|D97757)"/i);
  assert.match(svg, /translate\(128 128\) scale\(1\.15\) translate\(-128 -128\)/);
  const chip = loadLogos().providerLogo("cursor", { chip: true });
  assert.match(chip, /fill="#1b1a18" stroke="#393836"/);
  for (const [, , fill] of facets) assert.ok(chip.includes(`fill="${fill}"`));
  const page = readFileSync(new URL("../src/serve/page.html", import.meta.url), "utf8");
  assert.match(page, /--p-cursor:#1b1a18/);
});

test("Cursor chip text, border and body contrast with the disc", () => {
  const page = readFileSync(new URL("../src/serve/page.html", import.meta.url), "utf8");
  const chip = page.match(/\.pchip\.cursor\s*\{([^}]+)\}/)?.[1] || "";
  const border = page.match(/\.pchip\.cursor:has\(>\.pdisc\)\s*\{([^}]+)\}/)?.[1] || "";
  const colour = (block, prop) => block.match(new RegExp(`(?:^|;)\\s*${prop}:(#[0-9a-f]{6})`, "i"))?.[1]?.toLowerCase() ?? null;
  assert.deepEqual({
    text: colour(chip, "color"),
    border: border.match(/box-shadow:inset 0 0 0 1px (#[0-9a-f]{6})/i)?.[1]?.toLowerCase() ?? null,
    body: colour(chip, "background"),
  }, { text: "#eeeeee", border: "#393836", body: "#222120" });
});

test("Cursor coin variables colour the body, details and eyes", () => {
  const page = readFileSync(new URL("../src/serve/page.html", import.meta.url), "utf8");
  const css = page.match(/\.coins\.cursor\s*\{([^}]+)\}/)?.[1] || "";
  const coin = page.match(/<g id="coin">([\s\S]*?)<\/g>\s*<\/defs>/)?.[1] || "";
  const declared = Object.fromEntries([...css.matchAll(/--coin-([a-z]+):(#[0-9a-f]{6})/gi)].map((m) => [m[1], m[2].toLowerCase()]));
  const expected = { edge: "#1b1a18", top: "#1b1a18", face: "#222120", robot: "#1b1a18", screen: "#222120", line: "#999999", eye: "#eeeeee" };
  assert.deepEqual({
    declared,
    bound: Object.keys(expected).filter((name) => coin.includes(`var(--coin-${name},`)),
  }, { declared: expected, bound: Object.keys(expected) });
});

test("a coin with no provider class keeps the gold fallbacks", () => {
  const page = readFileSync(new URL("../src/serve/page.html", import.meta.url), "utf8");
  const coin = page.match(/<g id="coin">([\s\S]*?)<\/g>\s*<\/defs>/)?.[1] || "";
  assert.deepEqual(["#ffc62e", "#ffd84b", "#8a4500"].filter((hex) => coin.includes(hex)), ["#ffc62e", "#ffd84b", "#8a4500"]);
});

test("run stack renders four provider discs and unknown initial", () => {
  const page = readFileSync(new URL("../src/serve/page.html", import.meta.url), "utf8");
  const stack = page.match(/const stack = \(r\) =>[^\n]+/)[0];
  const context = { window: { swarmLogos: loadLogos() }, done: true, esc: (s) => s };
  const html = vm.runInNewContext(`${stack}\nstack({ providerTokens: { cursor: 5, claude: 4, ollama: 3, codex: 2, mystery: 1 } })`, context);
  assert.equal((html.match(/class="pitem/g) || []).length, 5);
  assert.equal((html.match(/class="plogo pdisc"/g) || []).length, 4);
  assert.match(html, /class="pinit" role="img" aria-label="mystery">M/);
});

test("providerLogo recolours black marks and keeps Claude's brand colour", () => {
  const logos = loadLogos();
  assert.match(logos.providerLogo("ollama"), /fill="currentColor"/);
  assert.match(logos.providerLogo("codex"), /fill="currentColor"/);
  assert.match(logos.providerLogo("claude"), /fill="#D97757"/);
});

test("providerLogo strips title elements and marks decorative SVGs hidden", () => {
  const logo = loadLogos().providerLogo("ollama");
  assert.doesNotMatch(logo, /<title>/);
  assert.match(logo, /class="plogo"/);
  assert.match(logo, /aria-hidden="true"/);
});

test("anthropic, uppercase ANTHROPIC, and claude resolve to the same logo", () => {
  const { providerLogo } = loadLogos();
  assert.equal(providerLogo("anthropic"), providerLogo("claude"));
  assert.equal(providerLogo("ANTHROPIC"), providerLogo("claude"));
});

test("unknown providers have no logo", () => {
  assert.equal(loadLogos().providerLogo("custom-provider"), "");
});

test("an explicit provider label makes the logo accessible and escapes its value", () => {
  const logo = loadLogos().providerLogo("ollama", { label: 'x"><script>' });
  assert.match(logo, /role="img"/);
  assert.match(logo, /aria-label="x&quot;&gt;&lt;script&gt;"/);
  assert.doesNotMatch(logo, /aria-hidden/);
});

// The chip disc's colours per provider. The stored SVGs are never edited, so the
// disc, its ring and the mark's colour are all render-time.
const DISCS = {
  ollama: { disc: "#fff", ring: "#d4d4d4", mark: "#000" },
  codex: { disc: "#10A37F", ring: "#087f64", mark: "#fff" },
  claude: { disc: "#D97757", ring: "#b75e42", mark: "#fff" },
};

test("a chip draws the provider's disc and ring, and recolours the mark to the chip's colour", () => {
  const { providerLogo } = loadLogos();
  for (const [name, c] of Object.entries(DISCS)) {
    const chip = providerLogo(name, { chip: true });
    assert.match(chip, new RegExp(`<circle[^>]*fill="${c.disc}"[^>]*stroke="${c.ring}"`), `${name}: disc fill and ring`);
    const fills = [...chip.matchAll(/fill="([^"]+)"/g)].map((m) => m[1]);
    assert.deepEqual([...new Set(fills)].sort(), [c.disc, c.mark].sort(), `${name}: only the disc and the mark are filled`);
    // The mark fills 48/64 (75%) of the disc's diameter.
    assert.match(chip, /translate\(8 8\) scale\(0\.1875\)/, `${name}: the mark sits at 75% of the disc`);
  }
});

test("a chip has no per-chip SVG filter — the shadow and pulse are CSS", () => {
  for (const name of Object.keys(DISCS)) {
    const chip = loadLogos().providerLogo(name, { chip: true });
    assert.doesNotMatch(chip, /<filter|url\(#/, `${name}: a filter def per chip would duplicate ids in the page`);
    assert.doesNotMatch(chip, /<title>/);
  }
});

test("a chip takes the same label rules as a free-standing logo", () => {
  const { providerLogo } = loadLogos();
  assert.match(providerLogo("codex", { chip: true, label: "codex" }), /role="img" aria-label="codex"/);
  const unlabelled = providerLogo("codex", { chip: true });
  assert.match(unlabelled, /aria-hidden="true"/);
  assert.doesNotMatch(unlabelled, /role="img"/);
});

test("dashboard declares a dark-only colour scheme so forced dark mode leaves the chip marks alone", () => {
  // Brave/Chrome auto-dark repaints the black Ollama mark white on its white disc unless the page opts out.
  const page = readFileSync(new URL("../src/serve/page.html", import.meta.url), "utf8");
  assert.ok(page.includes(`<meta name="color-scheme" content="dark">`), "page.html must declare <meta name=\"color-scheme\" content=\"dark\">");
});

test("Antigravity SVG, chip, coin, 5-provider stack, and setup/manifest docs match contract", () => {
  const svg = readFileSync(new URL("antigravity.svg", dir), "utf8");
  assert.match(svg, /viewBox="0 0 256 256"/);
  assert.match(svg, /<linearGradient/);
  assert.doesNotMatch(svg, /<circle/i);
  assert.doesNotMatch(svg, /<filter/i);

  const logos = loadLogos();
  const a1 = logos.providerLogo("antigravity");
  const a2 = logos.providerLogo("antigravity");
  assert.match(a1, /url\(#ag_b_\d+\)/);
  assert.notEqual(a1.match(/id="(ag_b_\d+)"/)?.[1], a2.match(/id="(ag_b_\d+)"/)?.[1], "repeated logos must not collide on gradient ids");
  const chip = logos.providerLogo("antigravity", { chip: true });
  assert.match(chip, /<circle[^>]*fill="#1a2b4d"[^>]*stroke="#4285F4"/);
  assert.match(chip, /translate\(8 8\) scale\(0\.1875\)/);
  assert.doesNotMatch(chip, /<filter/i);

  const page = readFileSync(new URL("../src/serve/page.html", import.meta.url), "utf8");
  assert.match(page, /--p-antigravity:#4285f4/);
  assert.match(page, /\.pchip\.antigravity\s*\{\s*--pc:var\(--p-antigravity\)/);
  assert.match(page, /\.coins\.antigravity svg\s*\{\s*filter:hue-rotate\(195deg\) saturate\(\.9\)/);

  const stack = page.match(/const stack = \(r\) =>[^\n]+/)[0];
  const ctx = { window: { swarmLogos: logos }, done: true, esc: (s) => s };
  const html = vm.runInNewContext(`${stack}\nstack({ providerTokens: { claude: 5, codex: 4, ollama: 3, cursor: 2, antigravity: 1 } })`, ctx);
  assert.equal((html.match(/class="plogo pdisc"/g) || []).length, 5);

  const setup = readFileSync(new URL("../skills/swarm/references/setup.md", import.meta.url), "utf8");
  assert.match(setup, /defaultProviderRegistry\(\)/);
  assert.match(setup, /antigravity/);
  assert.match(setup, /providers\.antigravity\.enabled/);

  const fields = readFileSync(new URL("../skills/swarm/manifest-fields.md", import.meta.url), "utf8");
  for (const token of ["antigravity", "Codex and Antigravity get `Read,Grep,Glob`", "settings.env", "contextWindow", "writeRoots", "mcp_config.json", "--json-schema", "read_file"]) {
    assert.ok(fields.includes(token), `manifest-fields.md missing ${token}`);
  }
});
