// Render a plugin's brand icons from one committed 512px PNG: node scripts/render-brand-icons.mjs <mark-512.png> <out-dir>
// The mark must be a square 8-bit RGBA, non-interlaced PNG; anything else exits 1 naming the format it found.
import { readFileSync, writeFileSync, renameSync, mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { deflateSync, inflateSync } from "node:zlib";
import { fileURLToPath } from "node:url";

// Crockford-style CRC-32 table; node:zlib's crc32 exists only on newer Nodes.
const CRC = new Uint32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc32 = (buf) => {
  let c = 0xffffffff;
  for (const b of buf) c = CRC[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
const chunk = (type, data) => {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
};

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const fail = (message) => {
  process.stderr.write(`render-brand-icons: ${message}\n`);
  process.exit(1);
};

// Decode an 8-bit RGBA, non-interlaced PNG into straight-alpha RGBA pixels.
export function decodePng(png) {
  if (!png.subarray(0, 8).equals(SIGNATURE)) fail("not a PNG (signature)");
  let width, height, bitDepth, colorType, compression, filter, interlace;
  const idat = [];
  for (let i = 8; i < png.length;) {
    if (i + 8 > png.length) fail("truncated PNG chunk header");
    const length = png.readUInt32BE(i);
    const type = png.toString("ascii", i + 4, i + 8);
    const data = png.subarray(i + 8, i + 8 + length);
    if (data.length !== length) fail(`truncated ${type} chunk`);
    if (type === "IHDR") {
      width = data.readUInt32BE(0); height = data.readUInt32BE(4);
      bitDepth = data[8]; colorType = data[9]; compression = data[10]; filter = data[11]; interlace = data[12];
    } else if (type === "IDAT") idat.push(data);
    else if (type === "IEND") break;
    i += length + 12;
  }
  const format = `${width}x${height} bit depth ${bitDepth} colour type ${colorType} interlace ${interlace}`;
  if (!width || !height) fail("PNG has no IHDR");
  if (bitDepth !== 8 || colorType !== 6 || compression !== 0 || filter !== 0 || interlace !== 0) {
    fail(`unsupported PNG: ${format}; expected 8-bit RGBA, non-interlaced`);
  }
  if (!idat.length) fail("PNG has no IDAT");
  const raw = inflateSync(Buffer.concat(idat));
  const bpp = 4;
  const stride = width * bpp;
  if (raw.length !== height * (stride + 1)) fail(`PNG scanlines are ${raw.length} bytes; expected ${height * (stride + 1)}`);
  const pixels = Buffer.alloc(width * height * bpp);
  const paeth = (a, b, c) => {
    const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
  };
  for (let y = 0; y < height; y++) {
    const row = y * (stride + 1);
    const kind = raw[row];
    for (let x = 0; x < stride; x++) {
      const cur = raw[row + 1 + x];
      const left = x >= bpp ? pixels[y * stride + x - bpp] : 0;
      const up = y ? pixels[(y - 1) * stride + x] : 0;
      const upLeft = y && x >= bpp ? pixels[(y - 1) * stride + x - bpp] : 0;
      let v;
      if (kind === 0) v = cur;
      else if (kind === 1) v = cur + left;
      else if (kind === 2) v = cur + up;
      else if (kind === 3) v = cur + ((left + up) >> 1);
      else if (kind === 4) v = cur + paeth(left, up, upLeft);
      else fail(`unsupported PNG filter type ${kind} on row ${y}`);
      pixels[y * stride + x] = v & 0xff;
    }
  }
  return { width, height, pixels };
}

// Encode straight-alpha RGBA pixels as an 8-bit RGBA, non-interlaced PNG.
export function encodePng(width, height, pixels) {
  const stride = width * 4;
  const raw = Buffer.alloc(height * (stride + 1));
  for (let y = 0; y < height; y++) pixels.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([SIGNATURE, chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw, { level: 9 })), chunk("IEND", Buffer.alloc(0))]);
}

// Area-weighted box downscale in premultiplied alpha, so the transparent field under an
// edge cannot drag a dark fringe into it. The caller gets straight-alpha RGBA.
export function downscale({ width, height, pixels }, size) {
  const out = Buffer.alloc(size * size * 4);
  const sx = width / size, sy = height / size;
  for (let y = 0; y < size; y++) {
    const y0 = y * sy, y1 = y0 + sy;
    for (let x = 0; x < size; x++) {
      const x0 = x * sx, x1 = x0 + sx;
      let aw = 0, rw = 0, gw = 0, bw = 0, wsum = 0;
      for (let py = Math.floor(y0); py < Math.ceil(y1); py++) {
        const wy = Math.min(y1, py + 1) - Math.max(y0, py);
        if (wy <= 0) continue;
        for (let px = Math.floor(x0); px < Math.ceil(x1); px++) {
          const wx = Math.min(x1, px + 1) - Math.max(x0, px);
          if (wx <= 0) continue;
          const w = wx * wy;
          const i = (py * width + px) * 4;
          const a = pixels[i + 3];
          aw += a * w; rw += pixels[i] * a * w; gw += pixels[i + 1] * a * w; bw += pixels[i + 2] * a * w;
          wsum += w;
        }
      }
      const o = (y * size + x) * 4;
      out[o + 3] = Math.round(aw / wsum);
      if (aw) { out[o] = Math.round(rw / aw); out[o + 1] = Math.round(gw / aw); out[o + 2] = Math.round(bw / aw); }
    }
  }
  return out;
}

// The colour behind the mark: the corner pixel's own, which is the field a mark drawn on
// a textured square carries. A maskable tile must be opaque, so a fully transparent
// corner — whose RGB is hidden — fills black instead of lending that hidden colour.
export function backgroundOf({ pixels }, tileColour) {
  return pixels[3] === 0 ? [...tileColour, 255] : [pixels[0], pixels[1], pixels[2], 255];
}

// The mark scaled into the central 75% of an opaque tile and centred, with the mark's own
// colour padding the rest: the launcher's mask shows only the middle of the tile. The mark
// is wider than tall, so 75% is what makes its height match torrent-hub's on the splash.
const MASKABLE_FILL = 0.75;
export function maskable(mark, size, background) {
  const inner = Math.round(size * MASKABLE_FILL);
  const scaled = downscale(mark, inner);
  const offset = Math.floor((size - inner) / 2);
  const out = Buffer.alloc(size * size * 4);
  for (let i = 0; i < out.length; i += 4) out.set(background, i);
  for (let y = 0; y < inner; y++) {
    for (let x = 0; x < inner; x++) {
      const s = (y * inner + x) * 4;
      const sa = scaled[s + 3] / 255;
      if (!sa) continue;
      const o = ((y + offset) * size + (x + offset)) * 4;
      const ba = out[o + 3] / 255;
      const oa = sa + ba * (1 - sa);
      for (let c = 0; c < 3; c++) out[o + c] = Math.round((scaled[s + c] * sa + out[o + c] * ba * (1 - sa)) / oa);
      out[o + 3] = Math.round(oa * 255);
    }
  }
  return out;
}

const writeAtomic = (path, bytes) => {
  writeFileSync(`${path}.tmp`, bytes);
  renameSync(`${path}.tmp`, path);
};

// Every file the brand surface reads: the plain downscales, the two maskable tiles, the
// 32px mark the page and tray wear, and the 512px master (icon-512.png and swarm-512.png).
export function renderBrandIcons(markBytes, outDir, tileColour) {
  const mark = decodePng(markBytes);
  const background = backgroundOf(mark, tileColour);
  mkdirSync(outDir, { recursive: true });
  const write = (name, size) => writeAtomic(join(outDir, name), encodePng(size, size, downscale(mark, size)));
  write("icon-180.png", 180);
  write("icon-192.png", 192);
  write("icon-512.png", 512);
  writeAtomic(join(outDir, "icon-maskable-192.png"), encodePng(192, 192, maskable(mark, 192, background)));
  writeAtomic(join(outDir, "icon-maskable-512.png"), encodePng(512, 512, maskable(mark, 512, background)));
  write("swarm-32.png", 32);
  write("swarm-512.png", 512);
  return ["icon-180.png", "icon-192.png", "icon-512.png", "icon-maskable-192.png", "icon-maskable-512.png",
    "swarm-32.png", "swarm-512.png"];
}

const isEntry = () => {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
  } catch {
    return false;
  }
};

if (isEntry()) {
  const [markPath, outDir, tile] = process.argv.slice(2);
  // The tile colour fills behind a transparent mark: the manifest's background_color, so
  // the launcher and splash screen show no square of a different shade.
  if (!markPath || !outDir || !/^#[0-9a-f]{6}$/i.test(tile ?? "")) fail("usage: render-brand-icons.mjs <mark-512.png> <out-dir> <tile #rrggbb>");
  renderBrandIcons(readFileSync(markPath), outDir, [1, 3, 5].map((i) => parseInt(tile.slice(i, i + 2), 16)));
}
