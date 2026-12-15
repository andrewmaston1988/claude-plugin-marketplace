// The PWA manifest and the token-rewriting of the page's brand asset URLs.
import { ICON_SIZES, MASKABLE_SIZES } from "./icon.mjs";

const MANIFEST = {
  name: "swarm",
  short_name: "swarm",
  start_url: "/",
  display: "standalone",
  launch_handler: { client_mode: "navigate-existing" },
  background_color: "#101219",
  theme_color: "#101219",
  icons: [
    ...ICON_SIZES.map((s) => ({ src: `/icon-${s}.png`, sizes: `${s}x${s}`, type: "image/png", purpose: "any" })),
    ...MASKABLE_SIZES.map((s) => ({ src: `/icon-maskable-${s}.png`, sizes: `${s}x${s}`, type: "image/png", purpose: "maskable" })),
  ],
};
// An installed dashboard launches from the manifest, so a protected server signs the
// start URL and every icon it names with the token the manifest was fetched with.
export const manifestFor = (token) => token
  ? {
    ...MANIFEST,
    start_url: `/?t=${encodeURIComponent(token)}`,
    icons: MANIFEST.icons.map((icon) => ({ ...icon, src: `${icon.src}?t=${encodeURIComponent(token)}` })),
  }
  : MANIFEST;

// The page carries its brand assets as static markup, and a browser starts fetching a
// <link> or <img> while parsing it — before any script could add a query. A protected
// page is therefore served with the token already on every one of them.
const BRAND_ASSET_URL = /(<(?:link|img)\b[^>]*?\b(?:href|src))="(\/(?:manifest\.webmanifest|favicon\.svg|icon-\d+\.png|swarm-32\.png))"/g;
export const tokenised = (html, token) => token ? html.replace(BRAND_ASSET_URL, (_, attr, url) => `${attr}="${url}?t=${encodeURIComponent(token)}"`) : html;
