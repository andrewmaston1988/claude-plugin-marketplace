// The brand surface: the committed mark is served byte-for-byte, the SVG favicon is
// a real route, the render script reproduces every committed icon, and the page puts
// the logo in the desktop sidebar and every mobile header. No test here leaves the
// machine: the server is loopback and the render script is a local child process.
import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, existsSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import http from "node:http";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { ICON_SIZES, MASKABLE_SIZES } from "./helpers/serve-rust-bridge.mjs";
import { cfg, seedHome, withServer } from "./helpers/serve-fixture.mjs";
import { backgroundOf, maskable } from "../scripts/render-brand-icons.mjs";
import { loadPage, listData, listRow, serialize } from "./helpers/page-harness.mjs";

const BRAND = fileURLToPath(new URL("../src/serve/brand/", import.meta.url));
const SCRIPT = fileURLToPath(new URL("../scripts/render-brand-icons.mjs", import.meta.url));
const README_SVG = fileURLToPath(new URL("../docs/assets/swarm.svg", import.meta.url));
const PAGE_SRC = fileURLToPath(new URL("../src/serve/page.html", import.meta.url));
const CSS_SRC = fileURLToPath(new URL("../src/serve/desktop.css", import.meta.url));
const brandBytes = (name) => readFileSync(join(BRAND, name));

// Every icon the manifest declares, in one list: path, committed file, declared size.
const ICONS = [
  ...ICON_SIZES.map((size) => ({ size, name: `icon-${size}.png`, route: `/icon-${size}.png` })),
  ...MASKABLE_SIZES.map((size) => ({ size, name: `icon-maskable-${size}.png`, route: `/icon-maskable-${size}.png` })),
];

// Every file the renderer writes, including the tray and page marks it copies or scales
// from the master. A master swap must regenerate all of them.
const OUTPUTS = [...ICONS.map(({ name }) => name), "swarm-32.png", "swarm-512.png"];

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
      // An installed dashboard launches from the manifest, so its start URL and every
      // icon it names must carry the token the manifest itself was loaded with.
      const manifestUrl = emitted.find((u) => u.startsWith("/manifest.webmanifest"));
      assert.ok(manifestUrl, "the page links the manifest");
      const manifestRes = await getBinary(port, manifestUrl);
      assert.equal(manifestRes.status, 200, `${manifestUrl} is served with the token`);
      const manifest = JSON.parse(manifestRes.body.toString("utf8"));
      for (const u of [manifest.start_url, ...manifest.icons.map((i) => i.src)]) {
        assert.match(u, /[?&]t=s3cret$/, `${u} carries the token the manifest was loaded with`);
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

test("token-bearing brand assets are private, no-store; untokened ones stay publicly cacheable", async () => {
  const { home } = seedHome();
  try {
    await withServer({ home, cfg: cfg({ token: "s3cret" }) }, async ({ port }) => {
      for (const p of ["/swarm-32.png?t=s3cret", "/favicon.svg?t=s3cret", "/icon-192.png?t=s3cret", "/icon-maskable-192.png?t=s3cret"]) {
        const got = await getBinary(port, p);
        assert.equal(got.status, 200, `${p} status`);
        assert.equal(got.headers["cache-control"], "private, no-store", `${p} carries a token in its URI and must not enter a shared cache`);
      }
    });
    await withServer({ home }, async ({ port }) => {
      for (const p of ["/swarm-32.png", "/favicon.svg", "/icon-192.png"]) {
        const got = await getBinary(port, p);
        assert.equal(got.status, 200, `${p} status`);
        assert.equal(got.headers["cache-control"], "public, max-age=86400", `${p} keeps the public caching an untokened asset had`);
      }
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

test("render-brand-icons.mjs into a temp dir reproduces every committed brand file byte for byte", () => {
  const out = mkdtempSync(join(tmpdir(), "swarm-brand-render-"));
  try {
    const run = spawnSync(process.execPath, [SCRIPT, join(BRAND, "swarm-512.png"), out, "#101219"], { encoding: "utf8" });
    assert.equal(run.status, 0, `render script: ${run.stderr || run.stdout}`);
    for (const name of OUTPUTS) {
      assert.deepEqual(readFileSync(join(out, name)), brandBytes(name), `${name} is reproducible`);
    }
  } finally { rmSync(out, { recursive: true, force: true }); }
});

test("the renderer writes exactly the committed brand files, and no unread 16px mark ships", () => {
  const out = mkdtempSync(join(tmpdir(), "swarm-brand-exact-"));
  try {
    const run = spawnSync(process.execPath, [SCRIPT, join(BRAND, "swarm-512.png"), out, "#101219"], { encoding: "utf8" });
    assert.equal(run.status, 0, `render script: ${run.stderr || run.stdout}`);
    assert.deepEqual(readdirSync(out).sort(), [...OUTPUTS].sort(), "the renderer writes exactly the files the brand surface reads");
    assert.equal(existsSync(join(BRAND, "swarm-16.png")), false, "the 16px mark has no consumer and is not committed");
  } finally { rmSync(out, { recursive: true, force: true }); }
});

test("invoking the renderer through a symlink writes every output", { skip: process.platform === "win32" ? "file symlinks need a privilege the Windows runner lacks" : false }, () => {
  const dir = mkdtempSync(join(tmpdir(), "swarm-brand-link-"));
  try {
    const link = join(dir, "render-brand-icons.mjs");
    symlinkSync(SCRIPT, link);
    const out = join(dir, "out");
    const run = spawnSync(process.execPath, [link, join(BRAND, "swarm-512.png"), out, "#101219"], { encoding: "utf8" });
    assert.equal(run.status, 0, `render script through a symlink: ${run.stderr || run.stdout}`);
    for (const name of OUTPUTS) {
      assert.deepEqual(readFileSync(join(out, name)), brandBytes(name), `${name} written through a symlink`);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("every rendered icon decodes to its declared size in IHDR", () => {
  for (const { size, name } of ICONS) {
    const png = brandBytes(name);
    assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], `${name} PNG signature`);
    assert.equal(png.readUInt32BE(16), size, `${name} IHDR width`);
    assert.equal(png.readUInt32BE(20), size, `${name} IHDR height`);
  }
  for (const [name, size] of [["swarm-32.png", 32], ["swarm-512.png", 512]]) {
    const png = brandBytes(name);
    assert.equal(png.readUInt32BE(16), size, `${name} IHDR width`);
    assert.equal(png.readUInt32BE(20), size, `${name} IHDR height`);
  }
});

test("a transparent corner's hidden RGB does not become the maskable fill; the tile colour does", () => {
  const size = 16;
  const pixels = Buffer.alloc(size * size * 4);
  for (let i = 0; i < pixels.length; i += 4) pixels.set([0x22, 0x07, 0x53, 255], i);
  pixels.set([255, 255, 255, 0], 0);
  const mark = { width: size, height: size, pixels };
  const background = backgroundOf(mark, [0x10, 0x12, 0x19]);
  assert.deepEqual(background, [0x10, 0x12, 0x19, 255], "a transparent corner takes the tile colour");
  assert.deepEqual([...maskable(mark, size, background).subarray(0, 4)], [0x10, 0x12, 0x19, 255], "the padding is the fill colour");
});

test("the README's logo and the served favicon are one SVG titled swarm", () => {
  const served = brandBytes("swarm.svg").toString("utf8");
  const readme = readFileSync(README_SVG, "utf8");
  assert.equal(readme.replace(/\r\n/g, "\n"), served.replace(/\r\n/g, "\n"), "docs/assets/swarm.svg is a byte-identical copy of src/serve/brand/swarm.svg");
  assert.match(served, /<title>swarm<\/title>/, "the served SVG is titled with the product name");
});

test("the renderer's header states the input contract in at most two lines", () => {
  const src = readFileSync(SCRIPT, "utf8");
  const header = src.match(/^(?:\/\/[^\n]*\n)+/);
  assert.ok(header, "the renderer opens with a comment");
  const lines = header[0].trimEnd().split("\n").length;
  assert.ok(lines <= 2, `the header is ${lines} comment lines`);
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
  assert.match(brand, /<img[^>]*src="\/swarm-textured\.png"[^>]*alt="swarm"/, "the textured mark, named");
  assert.match(brand, />swarm</, "the word follows the logo");

  // Mobile: the one header builder every view routes through carries the logo.
  assert.match(src, /const headerHtml = \(title, sub, extra = ""\) => `<img class="brand-mobile"[^`]*src="\$\{q\("\/swarm-textured\.png\?v=__BRAND_V__"\)\}"[^`]*alt="swarm">/, "headerHtml prefixes every header with the textured mark, versioned and token-aware");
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

  // The runs title names the product beside the logo; breadcrumbs keep the word too.
  assert.match(src, /runs:\s*"swarm"/, "TAB_TITLE.runs says swarm");
  assert.match(src, /return \[\["swarm", "#\/"\]\]/, "the crumb label still says swarm");
});

test("the runs view renders the textured logo and the product name in its header", async () => {
  const P = loadPage();
  await P.flush();
  P.respondList(listData(listRow()));
  await P.flush();
  const hdr = serialize(P.hdr);
  assert.match(hdr, /<img class="brand-mobile"[^>]*src="\/swarm-textured\.png\?v=[^"]*"[^>]*alt="swarm">/, "the mobile header renders the textured mark");
  assert.match(hdr, /<b>swarm<\/b>/, "the runs title names the product");
});

test("every brand URL the page and manifest emit is versioned by the mark, so a logo swap is never served from cache", async () => {
  const { home } = seedHome();
  try {
    await withServer({ home }, async ({ port }) => {
      const page = (await getBinary(port, "/")).body.toString("utf8");
      const emitted = [...page.matchAll(/<(?:link|img)\b[^>]*?\b(?:href|src)="([^"]+)"/g)]
        .map((m) => m[1])
        .filter((u) => /^\/(icon-\d+\.png|swarm-32\.png|manifest\.webmanifest)(\?|$)/.test(u));
      assert.ok(emitted.length >= 3, `the page emits its brand URLs (saw: ${emitted.join(", ")})`);
      const manifest = JSON.parse((await getBinary(port, "/manifest.webmanifest")).body.toString("utf8"));
      const header = /class="brand-mobile" src="\$\{q\("([^"]+)"\)\}"/.exec(page)?.[1];
      assert.ok(header, "the page builds the header logo");
      for (const u of [...emitted, ...manifest.icons.map((i) => i.src), header]) {
        assert.match(u, /\?v=[0-9a-f]{8}$/, `${u} carries the mark's version`);
        assert.equal((await getBinary(port, u)).status, 200, `${u} is served`);
      }
    });
  } finally { rmSync(home, { recursive: true, force: true }); }
});
