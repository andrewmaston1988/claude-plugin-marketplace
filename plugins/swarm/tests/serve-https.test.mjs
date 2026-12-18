// The dashboard's https surface: the CA route, with and without TLS, and the
// maskable icons Chrome needs to mint a WebAPK whose icon fills the launcher.
import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import http from "node:http";
import https from "node:https";
import { inflateSync } from "node:zlib";
import { fileURLToPath } from "node:url";
import { ensureTls } from "./helpers/serve-rust-bridge.mjs";
import { decodePng } from "../scripts/render-brand-icons.mjs";
import { cfg, seedHome, withServer } from "./helpers/serve-fixture.mjs";

const BRAND = fileURLToPath(new URL("../src/serve/brand/", import.meta.url));

function iconPixels(png) {
  const size = png.readUInt32BE(16);
  const chunks = [];
  for (let i = 8; i < png.length;) {
    const length = png.readUInt32BE(i);
    if (png.toString("ascii", i + 4, i + 8) === "IDAT") chunks.push(png.subarray(i + 8, i + 8 + length));
    i += length + 12;
  }
  const raw = inflateSync(Buffer.concat(chunks));
  const bpp = 4;
  const stride = size * bpp;
  const pixels = Buffer.alloc(size * size * bpp);
  const paeth = (a, b, c) => {
    const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
  };
  for (let y = 0; y < size; y++) {
    const row = y * (stride + 1);
    const kind = raw[row];
    for (let x = 0; x < stride; x++) {
      const left = x >= bpp ? pixels[y * stride + x - bpp] : 0;
      const up = y ? pixels[(y - 1) * stride + x] : 0;
      const upLeft = y && x >= bpp ? pixels[(y - 1) * stride + x - bpp] : 0;
      let v = raw[row + 1 + x];
      if (kind === 1) v += left;
      else if (kind === 2) v += up;
      else if (kind === 3) v += (left + up) >> 1;
      else if (kind === 4) v += paeth(left, up, upLeft);
      pixels[y * stride + x] = v & 0xff;
    }
  }
  return { size, pixel: (x, y) => pixels.subarray((y * size + x) * bpp, (y * size + x) * bpp + bpp) };
}

test("the icon helper undoes the committed master's scanline filters", () => {
  const png = readFileSync(join(BRAND, "icon-512.png"));
  const helper = iconPixels(png);
  const truth = decodePng(png);
  const got = Buffer.alloc(truth.width * truth.height * 4);
  for (let y = 0; y < truth.height; y++) {
    for (let x = 0; x < truth.width; x++) got.set(helper.pixel(x, y), (y * truth.width + x) * 4);
  }
  // Buffer.equals, not deepEqual: a failing deepEqual on 1 MB buffers builds a multi-GB diff.
  assert.ok(got.equals(truth.pixels), "the helper reads a filtered scanline as though it were pixels");
});

test("CA route with HTTP follows ordinary token and not-found handling", async () => {
  const { home } = seedHome();
  try {
    await withServer({ home }, async ({ get }) => assert.equal((await get("/swarm-ca.crt")).status, 404));
    await withServer({ home, cfg: cfg({ token: "secret" }) }, async ({ get }) => assert.equal((await get("/swarm-ca.crt")).status, 401));
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("CA route serves the root over HTTPS without the dashboard token", async () => {
  const { home } = seedHome();
  try {
    const tls = ensureTls({ home, names: ["127.0.0.1"] });
    await withServer({ home, cfg: cfg({ token: "secret" }), seams: { tls } }, async ({ port }) => {
      const result = await new Promise((resolve, reject) => {
        https.get({ host: "127.0.0.1", port, path: "/swarm-ca.crt", ca: tls.caCertPem }, (res) => {
          const chunks = []; res.on("data", (chunk) => chunks.push(chunk));
          res.on("end", () => resolve({ status: res.statusCode, type: res.headers["content-type"], body: Buffer.concat(chunks).toString() }));
        }).on("error", reject);
      });
      assert.equal(result.status, 200);
      assert.equal(result.type, "application/x-x509-ca-cert");
      assert.equal(result.body, tls.caCertPem);
    });
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("manifest declares ordinary and maskable icons", async () => {
  const { home } = seedHome();
  try {
    await withServer({ home }, async ({ get }) => {
      const { body } = await get("/manifest.webmanifest");
      for (const [size, purpose] of [[192, "any"], [512, "any"], [512, "maskable"]]) {
        assert.ok(body.icons.some((i) => i.src.split("?")[0] === `/icon-${purpose === "maskable" ? "maskable-" : ""}${size}.png` && i.sizes === `${size}x${size}` && i.type === "image/png" && i.purpose === purpose), `${size} ${purpose}`);
      }
    });
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("maskable icon route returns a 512 PNG", async () => {
  const { home } = seedHome();
  try {
    await withServer({ home }, async ({ port }) => {
      const result = await new Promise((resolve, reject) => {
        http.get({ host: "127.0.0.1", port, path: "/icon-maskable-512.png" }, (res) => {
          const chunks = []; res.on("data", (chunk) => chunks.push(chunk));
          res.on("end", () => resolve({ status: res.statusCode, type: res.headers["content-type"], body: Buffer.concat(chunks) }));
        }).on("error", reject);
      });
      assert.equal(result.status, 200);
      assert.equal(result.type, "image/png");
      assert.deepEqual([...result.body.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
      assert.equal(result.body.readUInt32BE(16), 512);
      assert.equal(result.body.readUInt32BE(20), 512);
      const ordinaryPng = await new Promise((resolve, reject) => {
        http.get({ host: "127.0.0.1", port, path: "/icon-512.png" }, (res) => {
          const chunks = []; res.on("data", (chunk) => chunks.push(chunk));
          res.on("end", () => resolve(Buffer.concat(chunks)));
        }).on("error", reject);
      });
      const maskable = iconPixels(result.body);
      const ordinary = iconPixels(ordinaryPng);
      // A maskable tile must be opaque: Android crops it to its own shape, and a
      // transparent field would leave the launcher's wallpaper showing through.
      for (let y = 0; y < 512; y++) for (let x = 0; x < 512; x++) assert.equal(maskable.pixel(x, y)[3], 255, `alpha at ${x},${y}`);
      // The ordinary icon keeps the uploaded cut-out's transparent field for the
      // dashboard header; the maskable pads that mark into an opaque, central 80% tile.
      assert.equal(ordinary.pixel(0, 0)[3], 0);
      assert.equal(ordinary.pixel(5, 5)[3], 0, "the master's padding region is transparent");
      assert.equal(maskable.pixel(5, 5)[3], 255, "the maskable tile's padding region is opaque");
      let differing = 0;
      for (let y = 128; y < 384; y += 8) for (let x = 128; x < 384; x += 8) if (String(maskable.pixel(x, y)) !== String(ordinary.pixel(x, y))) differing++;
      assert.ok(differing > 512, `the maskable tile re-renders the mark smaller, not a copy of the master: ${differing} of 1024 sampled centre pixels differ`);
      const colours = new Set();
      for (let y = 0; y < 512; y += 16) for (let x = 0; x < 512; x += 16) colours.add(maskable.pixel(x, y).join(","));
      assert.ok(colours.size > 2, `the maskable tile carries the mark, not a flat square (${colours.size} colours)`);
    });
  } finally { rmSync(home, { recursive: true, force: true }); }
});
