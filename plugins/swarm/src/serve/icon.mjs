// The committed brand icons. scripts/render-brand-icons.mjs rasterises them from
// brand/swarm-512.png; the dashboard, the manifest and the tray serve those bytes
// untouched, so nothing rasterises an image at request time and no image library ships.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const ICON_SIZES = [180, 192, 512];
export const MASKABLE_SIZES = [192, 512];

// The Windows tray's size: the committed 32px mark, not a second drawing.
export const TRAY_ICON_SIZE = 32;

const brandPath = (name) => fileURLToPath(new URL(`./brand/${name}`, import.meta.url));
const cache = new Map();

// Committed files cannot change under a running process, so each is read once.
export function brandBytes(name) {
  if (!cache.has(name)) cache.set(name, readFileSync(brandPath(name)));
  return cache.get(name);
}

export const iconPng = (size, maskable) => brandBytes(`icon-${maskable ? "maskable-" : ""}${size}.png`);
export const trayIconPng = () => brandBytes("swarm-32.png");
