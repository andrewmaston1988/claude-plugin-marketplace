(function () {
  const logos = __SWARM_LOGO_SVGS__;
  // The chip disc, its ring and the mark's colour, per provider. The stored .svg
  // files are never edited: the mark's own fill is swapped to `mark` at render time.
  const discs = {
    claude: { disc: "#D97757", ring: "#b75e42", mark: "#fff" },
    codex: { disc: "#10A37F", ring: "#087f64", mark: "#fff" },
    cursor: { disc: "#1b1a18", ring: "#393836" },
    ollama: { disc: "#fff", ring: "#d4d4d4", mark: "#000" },
    antigravity: { disc: "#1a2b4d", ring: "#4285F4" },
  };
  let seq = 0;
  const scopeIds = (svg) => {
    if (!svg.includes('id="')) return svg;
    const tag = `_${++seq}`;
    return svg.replace(/\bid="([^"]+)"/g, (_, id) => `id="${id}${tag}"`).replace(/url\(#([^)]+)\)/g, (_, id) => `url(#${id}${tag})`);
  };
  const escapeAttr = (value) => String(value).replace(/[&<>\"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  // The provider's logo key, also its chip class: anthropic is claude's legacy id.
  const providerKey = (provider) => String(provider ?? "").toLowerCase().replace(/^anthropic$/, "claude");
  function providerLogo(provider, { chip, label } = {}) {
    const name = providerKey(provider);
    const source = logos[name];
    if (!source || (chip && !discs[name])) return "";
    const attrs = label === undefined ? 'aria-hidden="true"' : `role="img" aria-label="${escapeAttr(label)}"`;
    const bare = scopeIds(source.trim().replace(/<title>[\s\S]*?<\/title>\s*/i, ""));
    if (chip) {
      // Shadow and pulse are CSS on .pdisc — a <filter> def per chip would duplicate
      // ids across every chip in the page. 48/64 is 75% of the disc, per the reference.
      const mark = bare.replace(/^<svg[^>]*>/, "").replace(/<\/svg>$/, "").replace(/fill="#(?:000|D97757)"/gi, `fill="${discs[name].mark}"`);
      return `<svg class="plogo pdisc" ${attrs} xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><circle cx="32" cy="32" r="31" fill="${discs[name].disc}" stroke="${discs[name].ring}" stroke-width="2"/><g transform="translate(8 8) scale(0.1875)">${mark}</g></svg>`;
    }
    return bare.replace(/fill="#000"/g, 'fill="currentColor"').replace(/^<svg\b/, `<svg class="plogo" ${attrs}`);
  }
  window.swarmLogos = { providerLogo, providerKey };
})();
