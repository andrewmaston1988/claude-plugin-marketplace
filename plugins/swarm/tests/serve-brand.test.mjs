// The brand surface: the committed mark is served byte-for-byte, the SVG favicon is
// a real route, the render script reproduces every committed icon, and the page puts
// the logo in the desktop sidebar and every mobile header. No test here leaves the
// machine: the server is loopback and the render script is a local child process.
import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import http from "node:http";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { ICON_SIZES, MASKABLE_SIZES } from "../src/serve/icon.mjs";
import { cfg, seedHome, withServer } from "./helpers/serve-fixture.mjs";
import { loadPage, listData, listRow, serialize } from "./helpers/page-harness.mjs";

const BRAND = fileURLToPath(new URL("../src/serve/brand/", import.meta.url));
const SCRIPT = fileURLToPath(new URL("../scripts/render-brand-icons.mjs", import.meta.url));
const PAGE_SRC = fileURLToPath(new URL("../src/serve/page.html", import.meta.url));
const CSS_SRC = fileURLToPath(new URL("../src/serve/desktop.css", import.meta.url));
const brandBytes = (name) => readFileSync(join(BRAND, name));

// Every icon the manifest declares, in one list: path, committed file, declared size.
const ICONS = [
  ...ICON_SIZES.map((size) => ({ size, name: `icon-${size}.png`, route: `/icon-${size}.png` })),
  ...MASKABLE_SIZES.map((size) => ({ size, name: `icon-maskable-${size}.png`, route: `/icon-maskable-${size}.png` })),
];

const getBinary = (port, path) => new Promise((resolve, reject) => {
  http.get({ host: "127.0.0.1", port, path }, (res) => {
    const chunks = [];
    res.on("data", (c) => chunks.push(c));
    res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
  }).on("error", reject);
});

test("every icon route serves its committed brand bytes", async () => {
  const { home } = seedHome();
  try {
    await withServer({ home }, async ({ port }) => {
      for (const { name, route } of ICONS) {
        const got = await getBinary(port, route);
        assert.equal(got.status, 200, `${route} status`);
        assert.equal(got.headers["content-type"], "image/png", `${route} content type`);
        assert.deepEqual(got.body, brandBytes(name), `${route} is the committed ${name}`);
      }
    });
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("/favicon.svg serves the committed SVG as image/svg+xml", async () => {
  const { home } = seedHome();
  try {
    await withServer({ home }, async ({ port }) => {
      const got = await getBinary(port, "/favicon.svg");
      assert.equal(got.status, 200);
      assert.match(got.headers["content-type"], /^image\/svg\+xml/);
      assert.deepEqual(got.body, brandBytes("swarm.svg"), "the served bytes are brand/swarm.svg");
    });
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("a token-protected page emits brand URLs carrying the token, and each one serves", async () => {
  const { home } = seedHome();
  try {
    await withServer({ home, cfg: cfg({ token: "s3cret" }) }, async ({ port }) => {
      const page = await getBinary(port, "/?t=s3cret");
      assert.equal(page.status, 200);
      const emitted = [...page.body.toString("utf8").matchAll(/<(?:link|img)\b[^>]*?\b(?:href|src)="([^"]+)"/g)]
        .map((m) => m[1])
        .filter((u) => /^\/(favicon\.svg|icon-\d+\.png|swarm-32\.png|manifest\.webmanifest)(\?|$)/.test(u));
      assert.ok(emitted.length >= 2, `the page emits its brand URLs (saw: ${emitted.join(", ")})`);
      for (const u of emitted) {
        assert.match(u, /[?&]t=s3cret$/, `${u} carries the token the page was loaded with`);
        assert.equal((await getBinary(port, u)).status, 200, `${u} is served with the token`);
      }
      // The mobile header's logo is built at runtime, so no static rewrite reaches it:
      // the page has to put the token on it itself.
      const P = loadPage({ search: "?t=s3cret" });
      await P.flush();
      P.respondList(listData(listRow()));
      await P.flush();
      const src = /<img class="brand-mobile" src="([^"]+)"/.exec(serialize(P.hdr))?.[1];
      assert.ok(src, "the rendered header carries the logo");
      assert.match(src, /[?&]t=s3cret$/, "the rendered logo carries the token");
      assert.equal((await getBinary(port, src)).status, 200, "the rendered logo URL is served");
    });
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("/swarm-32.png serves the display-sized mark the sidebar and header wear", async () => {
  const { home } = seedHome();
  try {
    await withServer({ home }, async ({ port }) => {
      const got = await getBinary(port, "/swarm-32.png");
      assert.equal(got.status, 200);
      assert.equal(got.headers["content-type"], "image/png");
      assert.deepEqual(got.body, brandBytes("swarm-32.png"), "the served bytes are brand/swarm-32.png");
      assert.ok(got.body.length < brandBytes("icon-512.png").length, "the page's chrome does not fetch the master");
    });
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("render-brand-icons.mjs into a temp dir reproduces every committed icon byte for byte", () => {
  const out = mkdtempSync(join(tmpdir(), "swarm-brand-render-"));
  try {
    const run = spawnSync(process.execPath, [SCRIPT, join(BRAND, "swarm-512.png"), out], { encoding: "utf8" });
    assert.equal(run.status, 0, `render script: ${run.stderr || run.stdout}`);
    for (const { name } of ICONS) {
      assert.deepEqual(readFileSync(join(out, name)), brandBytes(name), `${name} is reproducible`);
    }
  } finally { rmSync(out, { recursive: true, force: true }); }
});

test("every rendered icon decodes to its declared size in IHDR", () => {
  for (const { size, name } of ICONS) {
    const png = brandBytes(name);
    assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], `${name} PNG signature`);
    assert.equal(png.readUInt32BE(16), size, `${name} IHDR width`);
    assert.equal(png.readUInt32BE(20), size, `${name} IHDR height`);
  }
});

test("the page links the SVG favicon, brands the desktop sidebar, and gives every mobile header the logo", () => {
  const src = readFileSync(PAGE_SRC, "utf8");

  // The SVG favicon is declared ahead of the PNG, so a browser that takes SVG takes it.
  const svgLink = src.indexOf('<link rel="icon" type="image/svg+xml" href="/favicon.svg">');
  const pngLink = src.indexOf('rel="icon" type="image/png"');
  assert.ok(svgLink >= 0, "the page links /favicon.svg");
  assert.ok(pngLink > svgLink, "the SVG link comes before the PNG link");

  // Desktop: the sidebar's brand header sits above its tabs, logo then the word.
  const nav = src.match(/<nav id="nav"[^]*?<\/nav>/);
  assert.ok(nav, "a #nav element exists");
  const brandAt = nav[0].indexOf('<div class="brand"');
  const firstTab = nav[0].indexOf("<a href=");
  assert.ok(brandAt >= 0, "the nav carries a brand header");
  assert.ok(brandAt < firstTab, "the brand header precedes the tabs");
  const brand = nav[0].slice(brandAt, firstTab);
  assert.match(brand, /<img[^>]*src="\/swarm-32\.png"[^>]*alt="swarm"/, "the 32px mark, named");
  assert.match(brand, />swarm</, "the word follows the logo");

  // Mobile: the one header builder every view routes through carries the logo.
  assert.match(src, /const headerHtml = \(title, sub, extra = ""\) => `<img class="brand-mobile"[^`]*src="\$\{q\("\/swarm-32\.png"\)\}"[^`]*alt="swarm">/, "headerHtml prefixes every header with the 32px mark, token-aware");
  assert.match(src, /const childHeader = .*headerHtml\(/, "child screens use headerHtml");
  assert.match(src, /function runHeaderHtml\([^)]*\) \{\s*return childHeader\(/, "the run screen uses headerHtml");

  // Neither layout shows the mark twice: the desktop header is desktop-only, the
  // mobile logo is hidden on desktop. The breakpoint's one home stays desktop.css,
  // so the styles live there and page.html declares none.
  const css = readFileSync(CSS_SRC, "utf8");
  assert.match(css, /\.brand\s*\{[^}]*display:\s*none/, "the sidebar brand is hidden by default");
  assert.match(css, /@media \(min-width: 68\.75em\)[^]*?\.brand\s*\{[^}]*display:\s*flex/, "and shown on desktop");
  assert.match(css, /@media \(min-width: 68\.75em\)[^]*?\.brand-mobile\s*\{[^}]*display:\s*none/, "the mobile logo is hidden on desktop");
  assert.doesNotMatch(src, /@media[^{]*(min-width|max-width)\s*:/, "no second breakpoint in page.html");

  // The runs title drops the wordmark; breadcrumbs keep the word "swarm".
  assert.doesNotMatch(src, /runs:\s*"swarm"/, "TAB_TITLE.runs no longer says swarm");
  assert.match(src, /return \[\["swarm", "#\/"\]\]/, "the crumb label still says swarm");
});

test("the runs view renders the logo and no wordmark in its header", async () => {
  const P = loadPage();
  await P.flush();
  P.respondList(listData(listRow()));
  await P.flush();
  const hdr = serialize(P.hdr);
  assert.match(hdr, /<img class="brand-mobile"[^>]*src="\/swarm-32\.png"[^>]*alt="swarm">/, "the mobile header renders the 32px mark");
  assert.doesNotMatch(hdr, />\s*swarm\s*</, "the runs title no longer renders the word");
});
