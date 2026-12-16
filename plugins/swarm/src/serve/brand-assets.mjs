// The PWA manifest and the token-rewriting of the page's brand asset URLs.
import { createHash } from "node:crypto";
import { ICON_SIZES, MASKABLE_SIZES, brandBytes } from "./icon.mjs";

// Brand URLs carry a hash of the mark, so a logo swap reaches browsers and installed
// apps that cached the old icons for a day.
const BRAND_FILES = [...ICON_SIZES.map((s) => `icon-${s}.png`), ...MASKABLE_SIZES.map((s) => `icon-maskable-${s}.png`), "swarm-32.png", "swarm-textured.png", "swarm-nav.svg"];
export const BRAND_VERSION = BRAND_FILES.reduce((h, f) => h.update(brandBytes(f)), createHash("sha1")).digest("hex").slice(0, 8);

const MANIFEST = {
  name: "swarm",
  short_name: "swarm",
  start_url: "/",
  display: "standalone",
  launch_handler: { client_mode: "navigate-existing" },
  background_color: "#101219",
  theme_color: "#101219",
  icons: [
    // 192 and 512 plus one 512 maskable, as torrent-hub ships: a smaller maskable lets
    // Chrome pick it for the splash screen, where the mark then shows small.
    ...[192, 512].map((s) => ({ src: `/icon-${s}.png?v=${BRAND_VERSION}`, sizes: `${s}x${s}`, type: "image/png", purpose: "any" })),
    { src: `/icon-maskable-512.png?v=${BRAND_VERSION}`, sizes: "512x512", type: "image/png", purpose: "maskable" },
  ],
};
// An installed dashboard launches from the manifest, so a protected server signs the
// start URL and every icon it names with the token the manifest was fetched with.
export const manifestFor = (token) => token
  ? {
    ...MANIFEST,
    start_url: `/?t=${encodeURIComponent(token)}`,
    icons: MANIFEST.icons.map((icon) => ({ ...icon, src: `${icon.src}&t=${encodeURIComponent(token)}` })),
  }
  : MANIFEST;

// The page carries its brand assets as static markup, and a browser starts fetching a
// <link> or <img> while parsing it — before any script could add a query. Every one is
// served versioned, and on a protected page with the token too; the header logo the
// script builds takes the version from __BRAND_V__.
const BRAND_ASSET_URL = /(<(?:link|img)\b[^>]*?\b(?:href|src))="(\/(?:manifest\.webmanifest|favicon\.svg|icon-\d+\.png|swarm-32\.png|swarm-textured\.png))"/g;
export const stampBrandUrls = (html, token) => html
  .replace(BRAND_ASSET_URL, (_, attr, url) => `${attr}="${url}?v=${BRAND_VERSION}${token ? `&t=${encodeURIComponent(token)}` : ""}"`)
  .replaceAll("__BRAND_V__", BRAND_VERSION);
