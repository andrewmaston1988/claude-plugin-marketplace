import { createProviderRegistry, defaultProviderAdapters } from "./providers.mjs";

function descriptorShape(descriptor) {
  if (!descriptor || typeof descriptor !== "object") throw new Error("runner descriptor must be an object");
  if (typeof descriptor.id !== "string" || !/^[a-z][a-z0-9-]*$/.test(descriptor.id)) {
    throw new Error("runner descriptor id must be a canonical lowercase identifier");
  }
  return descriptor;
}

// One runner per distinct `runnerId` the registered providers name. A provider that
// ships a full `runner` brings it; otherwise the runner delegates to the provider's
// own `buildInvocation`, which is how claude and ollama share the `claude` runner
// while building different argv/env. `overrides` replace a derived runner by id.
export function defaultRunnerDescriptors({
  providerRegistry = createProviderRegistry(defaultProviderAdapters()),
  overrides = [],
} = {}) {
  const byId = new Map(overrides.map((runner) => [runner.id, runner]));
  for (const adapter of providerRegistry.list()) {
    if (byId.has(adapter.runnerId)) continue;
    if (adapter.runner) { byId.set(adapter.runnerId, adapter.runner); continue; }
    const owners = providerRegistry.list().filter((a) => a.runnerId === adapter.runnerId && typeof a.buildInvocation === "function");
    byId.set(adapter.runnerId, {
      id: adapter.runnerId,
      ...(owners.length ? {
        buildInvocation: (task, prompt, context = {}) => {
          const owner = providerRegistry.get(context.provider);
          if (typeof owner.buildInvocation !== "function") throw new Error(`provider '${owner.id}' does not provide buildInvocation()`);
          return owner.buildInvocation(task, prompt, context);
        },
      } : {}),
    });
  }
  return [...byId.values()];
}

export function createRunnerRegistry(initial = [], {
  providerRegistry = createProviderRegistry(defaultProviderAdapters()),
} = {}) {
  const descriptors = new Map();

  function register(descriptor) {
    const valid = descriptorShape(descriptor);
    if (descriptors.has(valid.id)) throw new Error(`runner '${valid.id}' is already registered`);
    descriptors.set(valid.id, valid);
    return valid;
  }

  for (const descriptor of initial) register(descriptor);

  function get(id) {
    const descriptor = descriptors.get(String(id || "").toLowerCase());
    if (!descriptor) throw new Error(`unknown runner '${id}'`);
    return descriptor;
  }

  function resolve(provider, { authoredRunner } = {}) {
    if (authoredRunner !== undefined) throw new Error("runner is derived from provider and cannot be authored");
    const providerId = provider?.provider || provider?.id;
    if (typeof providerId !== "string") {
      throw new Error("runner resolution requires provider identity");
    }
    const adapter = providerRegistry.get(providerId);
    if (provider.runnerId !== undefined && provider.runnerId !== adapter.runnerId) {
      throw new Error(`provider '${providerId}' cannot use runner '${provider.runnerId}'; expected '${adapter.runnerId}'`);
    }
    return get(adapter.runnerId);
  }

  return { register, get, list: () => [...descriptors.values()], resolve };
}
