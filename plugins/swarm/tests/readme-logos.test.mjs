import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ASSET_DIR, readmeLogos } from "../scripts/readme-logos.mjs";

test("the README's provider chips match the dashboard's chip renderer", () => {
  for (const [name, svg] of Object.entries(readmeLogos())) {
    const committed = readFileSync(`${ASSET_DIR}${name}.svg`, "utf8").replace(/\r\n/g, "\n");
    assert.equal(committed, svg, `docs/assets/${name}.svg is stale — run node plugins/swarm/scripts/readme-logos.mjs`);
  }
});

test("every chip is a standalone SVG an <img> can render", () => {
  for (const [name, svg] of Object.entries(readmeLogos())) {
    assert.match(svg, /^<svg [^>]*xmlns="http:\/\/www\.w3\.org\/2000\/svg"/, `${name}: an <img> drops an SVG without xmlns`);
    assert.match(svg, /<circle [^>]*fill="#/, `${name}: no disc behind the mark`);
  }
});
