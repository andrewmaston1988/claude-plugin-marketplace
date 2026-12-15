// The provider key the page labels and normalises by: persisted legacy ids resolve
// to the product name at boot, before any token-gated script can load.
(function () {
  const providerKey = (provider) => String(provider ?? "").toLowerCase().replace(/^anthropic$/, "claude");
  window.swarmProviderKey = providerKey;
})();
