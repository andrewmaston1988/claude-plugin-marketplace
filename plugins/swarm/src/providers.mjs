import { CONTEXT_WINDOW_1M, claudeFamilyOf } from "./contracts.mjs";
import { buildClaudeInvocation, claudeCliArgs } from "./claude-invocation.mjs";
import { join } from "node:path";
import { checkQuota } from "./quota.mjs";
import { swarmHome } from "./config.mjs";
import { readClaudeCatalog, claudeCatalogIdentity } from "./claude-models.mjs";
import { readClaudeUsage } from "./claude-usage.mjs";
import { staleNotes } from "./usage.mjs";
import { isUnderRoot, normalizeForCompare } from "./roots.mjs";

// The registry's one list of capability names — `capability()` refuses anything
// not on it, and the adapter-contract test helper imports it rather than copying.
export const PROVIDER_CAPABILITIES = new Set([
  "discoverModels",
  "readUsage",
  "preflight",
  "invalidateAvailability",
  "costObservations",
  "billsInUsd",
  "familyOf",
  "rosterSource",
  "rosterStale",
]);

// How a provider's roster is renewed. `local` is a read of something already on
// this machine (Claude's catalog file), safe on any synchronous path; `network`
// costs a call and only ever runs where one is already expected. A provider that
// declares neither is treated as network: an unknown adapter's discovery is not
// something a request path may run.
export const ROSTER_HYDRATION = new Set(["local", "network"]);

// Probe clock. The ollama endpoint is a local daemon: if it is there it answers in
// milliseconds, and if it is not, nothing is gained by waiting longer than this.
const PROBE_TIMEOUT_MS = 2000;

// A model is one id. Whitespace or a control character means the field is not a
// model at all — a constant clash once set it to a 3 KB prompt — and trimming
// would hide exactly that, so the shape is judged before the trim.
const MODEL_MAX_CHARS = 200;
const MODEL_SHAPE_RE = /[\s\u0000-\u001f\u007f]/;

const quoteModel = (text) =>
  JSON.stringify(text.slice(0, 60)) + (text.length > 60 ? `… (${text.length} characters)` : "");

function modelShapeProblem(authored) {
  if (MODEL_SHAPE_RE.test(authored)) {
    return `model ${quoteModel(authored)} is not a model id — it carries whitespace or a control character; ` +
      `"model" takes one id such as "claude-opus-5", and prompt text belongs in "prompt"`;
  }
  if (authored.length > MODEL_MAX_CHARS) {
    return `model ${quoteModel(authored)} is ${authored.length} characters, over the ${MODEL_MAX_CHARS}-character limit — ` +
      `"model" takes one id such as "claude-opus-5", and prompt text belongs in "prompt"`;
  }
  return null;
}

// `[1m]` is the CLI window suffix dispatch appends from `contextWindow`
// (dispatch.mjs), so an authored one is a field in the wrong place, not a model id.
// Whether the id exists is the provider's catalog's call. A machine with no catalog
// cannot judge, so an empty one accepts rather than blocking every Claude leaf.
function claudeModelProblem(model, context = {}) {
  if (model.endsWith("[1m]")) {
    return `model '${model}' carries the "[1m]" window suffix — drop it and set "contextWindow": "1m" beside "model"; dispatch appends the suffix itself`;
  }
  const catalog = context.catalog ?? readClaudeCatalog(context.env ?? process.env);
  const ids = catalog.map((row) => row.model);
  if (!ids.length || ids.includes(model)) return null;
  return `model '${model}' is not in the claude catalog — provider "claude" takes a full catalog id; nearest: ${nearestIds(model, ids).join(", ")}`;
}

// Catalog ids containing the authored word, so a bare "opus" still lands on the opus rows.
function nearestIds(model, ids) {
  const word = model.toLowerCase();
  const near = ids.filter((id) => id.toLowerCase().includes(word));
  return (near.length ? near : ids).slice(0, 5);
}

// Shared by the codex descriptor here and the real adapter in codex.mjs, which
// does not go through descriptor(): rejects only ids carrying an Ollama ":tag".
// Claude ids are accepted here and on ollama (model-identity.test.mjs pins it).
export function codexModelProblem(model) {
  const value = String(model || "");
  if (!value) return null;
  if (value.includes(":")) {
    return `model '${value}' carries an Ollama tag (a ":suffix") — provider "codex" takes a Codex model id such as "gpt-5"`;
  }
  return null;
}

// Shape test local to this module: config.mjs owns its own for the user-file validation
// rules, and importing it here would couple the two.
function isConfigObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

export function providerConfig(config = {}, id) {
  const canonical = config?.providers?.[id];
  if (canonical && typeof canonical === "object" && !Array.isArray(canonical)) return canonical;
  if (id === "ollama" && config?.provider && typeof config.provider === "object") return config.provider;
  if (id === "codex" && config?.codex && typeof config.codex === "object") return config.codex;
  // A bare codex config has no provider block at all — the file IS the block. Guarded on
  // shape: a `null` config (a hook with no ~/.swarm/config.json yet) satisfied every `!`
  // test and was returned as a null block, crashing any caller that read a key off it.
  // It must also LOOK like a codex file: one of the keys only a codex config carries
  // (its bin path, sandbox mode, app-server args) — absence of the other provider
  // keys alone read an unrelated top-level `enabled` as Codex config.
  if (id === "codex" && isConfigObject(config) && !config.providers && !config.provider && !config.codex
      && (config.path !== undefined || config.sandbox !== undefined || config.appServerArgs !== undefined)) return config;
  return {};
}

// One resolution point for the two levels. A provider entry may only ever REMOVE a root
// from the top-level list, so each pair resolves to its NARROWER side by containment —
// an override, or a set-style equality test, is fail-open on one shape and permits
// nothing on another. `roots: undefined` is never configured, `[]` is the operator's
// deliberate denial, and `deniedBy` names the key whose edit actually binds.
export function allowedRootsFor(config = {}, id) {
  const top = Array.isArray(config?.allowedRoots) ? config.allowedRoots : undefined;
  const own = providerConfig(config, id).allowedRoots;
  const topLabel = "allowedRoots";
  // A canonical provider block puts the key under `providers`; the legacy spelling lives at
  // the root of the file. Same rule the refusal text has always used.
  const ownLabel = config?.providers?.[id] ? `providers.${id}.allowedRoots` : "provider.allowedRoots";
  if (own === undefined) return { roots: top, deniedBy: top === undefined ? ownLabel : topLabel };
  if (top === undefined) return { roots: own.slice(), deniedBy: ownLabel };
  return { roots: intersectRoots(own, top), deniedBy: bindsAtTopLevel(own, top) ? topLabel : ownLabel };
}

function intersectRoots(own, top) {
  const out = [];
  const seen = new Set();
  for (const a of own) {
    for (const b of top) {
      const kept = isUnderRoot(a, b) ? a : isUnderRoot(b, a) ? b : null;
      if (kept === null) continue;
      const key = normalizeForCompare(kept);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(kept);
    }
  }
  return out;
}

// True when the top-level list is the closer constraint — it sits under every root the
// provider named, so it is the key whose edit changes what is permitted.
function bindsAtTopLevel(own, top) {
  if (own.every((root) => top.some((t) => isUnderRoot(root, t)))) return false;
  return top.every((root) => own.some((o) => isUnderRoot(root, o)));
}

function adapterShape(adapter) {
  if (!adapter || typeof adapter !== "object") throw new Error("provider adapter must be an object");
  for (const field of ["id", "runnerId"]) {
    if (typeof adapter[field] !== "string" || !/^[a-z][a-z0-9-]*$/.test(adapter[field])) {
      throw new Error(`provider adapter ${field} must be a canonical lowercase identifier`);
    }
  }
  for (const method of ["enabled", "validateTask"]) {
    if (typeof adapter[method] !== "function") throw new Error(`provider '${adapter.id}' requires ${method}()`);
  }
  if (!adapter.capabilities || typeof adapter.capabilities !== "object" || Array.isArray(adapter.capabilities)) {
    throw new Error(`provider '${adapter.id}' capabilities must be an object`);
  }
  for (const [name, capability] of Object.entries(adapter.capabilities)) {
    if (!PROVIDER_CAPABILITIES.has(name)) throw new Error(`provider '${adapter.id}' has unknown capability '${name}'`);
    if (typeof capability !== "function") throw new Error(`provider '${adapter.id}' capability '${name}' must be a function`);
  }
  if (adapter.rosterHydration !== undefined && !ROSTER_HYDRATION.has(adapter.rosterHydration)) {
    throw new Error(`provider '${adapter.id}' rosterHydration must be one of: ${[...ROSTER_HYDRATION].join(", ")}`);
  }
  return adapter;
}

function configured(config, id, fallback) {
  const block = providerConfig(config, id);
  return typeof block?.enabled === "boolean" ? block.enabled : fallback;
}

function descriptor({ id, runnerId, defaultEnabled, validateModel = () => null, capabilities = {}, rosterHydration, buildInvocation, transcriptRunner, stampsRealModel }) {
  return {
    id,
    ...(stampsRealModel ? { stampsRealModel: true } : {}),
    runnerId,
    ...(rosterHydration ? { rosterHydration } : {}),
    ...(buildInvocation ? { buildInvocation } : {}),
    ...(transcriptRunner ? { transcriptRunner } : {}),
    enabled: (config) => configured(config, id, defaultEnabled),
    validateTask: (task, context) => {
      const problem = validateModel(String(task?.model || ""), context);
      return problem ? [problem] : [];
    },
    capabilities,
  };
}

// A probe with no clock is worse than a probe that fails: it hangs the command that
// ran it. Passing an AbortSignal to fetch is not enough, because a fetch that ignores
// the signal never settles — so the attempt races a timer instead, and the losing
// side is tagged rather than left as a rejection nothing awaits.
async function attemptWithin(run, ms) {
  let timer;
  const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve({ kind: "timeout" }), ms); });
  try {
    const attempt = run().then((value) => ({ kind: "value", value }), (error) => ({ kind: "error", error }));
    return await Promise.race([attempt, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

async function pingOllamaEndpoint({ config, fetch, timeoutMs = PROBE_TIMEOUT_MS } = {}) {
  const endpoint = providerConfig(config, "ollama").url;
  if (!endpoint) return { ok: true };
  const outcome = await attemptWithin(() => fetch(endpoint), timeoutMs);
  if (outcome.kind === "value") return { ok: true };
  if (outcome.kind === "timeout") {
    return { ok: false, error: `endpoint ${endpoint} did not answer within ${timeoutMs}ms — open-model tasks cannot dispatch. Is the provider running?` };
  }
  return { ok: false, error: `endpoint ${endpoint} is unreachable (${outcome.error.message}) — open-model tasks cannot dispatch. Is the provider running?` };
}

// One uniform answer to "can this provider dispatch right now?", for callers that must
// survive the answer: a throwing preflight is caught, a capability that reports ok:false
// keeps its own text, and `probed` separates "the preflight passed" from "there is no
// preflight to run" — setup renders this as the content of its question, and would
// otherwise tell the operator a provider answered when nothing was ever asked. A
// provider the config has switched OFF is reported unprobed too: nothing is claiming it
// works, and its preflight may spawn a process to answer a question nobody asked.
export async function probeProvider(id, { config = {}, registry, fetch = globalThis.fetch, ...deps } = {}) {
  const providers = registry || createDefaultProviderRegistry();
  if (!providers.get(id).enabled(config)) return { id, ok: true, detail: null, probed: false };
  const preflight = providers.capability(id, "preflight");
  if (!preflight) return { id, ok: true, detail: null, probed: false };
  try {
    const r = await preflight({ config, fetch, ...deps });
    if (r?.ok === false) return { id, ok: false, detail: r.error || "preflight reported a failure", probed: true };
    return { id, ok: true, detail: null, probed: true };
  } catch (e) {
    return { id, ok: false, detail: e.message, probed: true };
  }
}

// `now` arrives in both conventions — a NUMBER from a walk, a FUNCTION from io —
// or not at all; freeze it the way readClaudeUsage does.
export const readNow = (now) => (typeof now === "function" ? now() : typeof now === "number" ? now : Date.now());

async function preflightClaude({ config: cfg = {}, fetch, now, io, env, tasks = [] } = {}) {
  if (cfg.quotaPreflight === false) return { ok: true };
  const q = await checkQuota({
    cfg,
    fetch,
    now,
    cachePath: join(swarmHome(env), "quota-cache.json"),
    ...(env?.SWARM_CREDENTIALS && { credentialsPath: env.SWARM_CREDENTIALS }),
  });
  // A scoped limit grounds only the model it names — never the whole roster.
  // Match on the family token, because the two sides are written differently:
  // a leaf says "sonnet" or "claude-sonnet-5"; the endpoint may say "Sonnet"
  // OR "Claude Sonnet 4.5". A bare substring test in one direction misses the
  // multi-word form and would let an exhausted Sonnet bucket dispatch Sonnet.
  const FAMILY_RE = /(fable|opus|sonnet|haiku)/i;
  const familyOf = (s) => (String(s || "").match(FAMILY_RE)?.[1] || "").toLowerCase();
  const blockedScope = (model) =>
    (q?.exhaustedScopes || []).find((s) => {
      const mf = familyOf(model), sf = familyOf(s.scope);
      if (mf && sf) return mf === sf;
      // Scope names an unrecognised model: fall back to a two-way substring
      // test so an unclassifiable exhausted bucket still grounds that leaf.
      const m = String(model).toLowerCase(), sc = String(s.scope || "").toLowerCase();
      return Boolean(sc) && (m.includes(sc) || sc.includes(m));
    });
  if (q?.exhausted || q?.exhaustedScopes?.length) {
    const doomed = tasks.filter(
      (t) => !t.fallbackModel && (q.exhausted || blockedScope(t.model))
    );
    if (doomed.length) {
      const hit = q.exhausted ? q.worst : blockedScope(doomed[0].model);
      const what = q.exhausted
        ? `${hit.kind} at ${hit.percent}%`
        : `the ${hit.scope}-scoped limit is at ${hit.percent}%`;
      // A stale reading is the last number anyone saw, never evidence the account
      // is out: it warns and lets the leaf through. The dispatch-time quota path
      // still catches a genuine exhaustion on the first leaf.
      if (q.source !== "stale") {
        throw new Error(
          `Anthropic usage exhausted (${what}` +
          `${hit.resetsAt ? `, resets ${hit.resetsAt}` : ""}) — ` +
          `${doomed.length} Claude leaf(s) cannot dispatch: ${doomed.map((t) => t.id).join(", ")}. ` +
          `Recast to :cloud models, add fallbackModel, or re-run after reset.`
        );
      }
      const nowMs = readNow(now);
      const held = staleNotes(q, nowMs).join(" · ");
      io.stdout(`⚠ Anthropic usage reads exhausted (${what}) on a stale reading${held ? ` — ${held}` : ""} — dispatching anyway`);
    }
  }
  if (q && !q.exhausted && q.worst.percent >= (cfg.quotaWarnPct ?? 80)) {
    const nowMs = readNow(now);
    const held = staleNotes(q, nowMs);
    io?.stdout?.(
      `⚠ Anthropic usage at ${q.worst.percent}% (${q.worst.kind}` +
      `${q.worst.resetsAt ? `, resets ${q.worst.resetsAt}` : ""}) — Claude leaves may hit quota mid-run` +
      (held.length ? ` · ${held.join(" · ")}` : "")
    );
  }
  return { ok: true, usage: q };
}

// Ollama reaches open models through the Claude CLI: env mode points it at the
// provider's Anthropic-format endpoint, launch mode wraps it in a launcher template.
function buildOllamaInvocation(task, prompt, cfg, env = {}) {
  const ollama = providerConfig(cfg, "ollama");
  const { args, cliModel } = claudeCliArgs(task, prompt, cfg, { env });
  if (ollama.mode === "launch") {
    if (task.contextWindow === CONTEXT_WINDOW_1M) {
      throw new Error('contextWindow "1m" is unsupported with Ollama launch mode because the launcher rejects [1m] model names; use env mode or remove contextWindow');
    }
    // Template like "ollama launch claude --model {model} -- {args}":
    // {model} substitutes in place; the {args} token splices the claude args.
    const argv = [];
    for (const token of String(ollama.launchCmd).split(/\s+/).filter(Boolean)) {
      if (token === "{args}") argv.push(...args);
      else argv.push(token.replaceAll("{model}", cliModel));
    }
    return { argv, env: {}, runner: "claude", parser: "claude" };
  }
  // env mode: model name passes through verbatim (`minimax-m3:cloud`-style).
  return {
    argv: [cfg.claudePath || "claude", ...args],
    env: {
      ANTHROPIC_BASE_URL: ollama.url,
      ANTHROPIC_API_KEY: ollama.authToken,
      ANTHROPIC_MODEL: task.model,
    },
    runner: "claude",
    parser: "claude",
  };
}

// A launch-mode wrapper that isn't claude has stdout we cannot parse, so its binary
// name is the transcript runner — mustRead then fails the leaf closed.
function ollamaTranscriptRunner(cfg) {
  const ollama = providerConfig(cfg, "ollama");
  if (ollama.mode !== "launch") return "claude";
  const first = String(ollama.launchCmd || "").trim().split(/\s+/).filter(Boolean)[0] || "";
  const bin = first.replace(/\.(exe|cmd|bat|com)$/i, "").split(/[\\/]/).pop();
  return bin.toLowerCase() === "claude" ? "claude" : (bin || "unknown");
}

export function defaultProviderAdapters({ codexAdapter, ollamaCapabilities = {} } = {}) {
  return [
    descriptor({
      id: "claude",
      runnerId: "claude",
      stampsRealModel: true,
      defaultEnabled: true,
      rosterHydration: "local",
      validateModel: claudeModelProblem,
      buildInvocation: (task, prompt, context = {}) => buildClaudeInvocation(task, prompt, context.config || {}, context.env || {}),
      capabilities: {
        preflight: preflightClaude,
        discoverModels: readClaudeCatalog,
        readUsage: readClaudeUsage,
        billsInUsd: () => true,
        familyOf: claudeFamilyOf,
        rosterSource: (context = {}) => claudeCatalogIdentity(context?.env ?? process.env),
        // The catalog is a local file whose change is an exact signal, so this
        // provider ages on its identity, never on a clock.
        rosterStale: (entry, context = {}) => entry?.source !== claudeCatalogIdentity(context?.env ?? process.env),
      },
    }),
    descriptor({
      id: "ollama",
      runnerId: "claude",
      defaultEnabled: true,
      rosterHydration: "network",
      buildInvocation: (task, prompt, context = {}) => buildOllamaInvocation(task, prompt, context.config || {}, context.env || {}),
      transcriptRunner: (_task, cfg) => ollamaTranscriptRunner(cfg),
      capabilities: { preflight: pingOllamaEndpoint, ...ollamaCapabilities },
    }),
    codexAdapter || descriptor({
      id: "codex",
      runnerId: "codex",
      defaultEnabled: false,
      rosterHydration: "network",
      validateModel: codexModelProblem,
    }),
  ];
}

export function createDefaultProviderRegistry({ codexAdapter, ollamaCapabilities, additionalProviders = [] } = {}) {
  const registry = createProviderRegistry(defaultProviderAdapters({ codexAdapter, ollamaCapabilities }));
  for (const adapter of additionalProviders) registry.register(adapter);
  return registry;
}

// The one answer to "which providers is swarm allowed to reach": every surface that
// contacts or lists a provider filters through it, so a disabled one stays silent.
export function enabledProviderIds(config, registry) {
  return registry.list().filter((a) => a.enabled(config)).map((a) => a.id);
}

export function createProviderRegistry(initial = []) {
  const adapters = new Map();

  function register(adapter) {
    const valid = adapterShape(adapter);
    if (adapters.has(valid.id)) throw new Error(`provider '${valid.id}' is already registered`);
    adapters.set(valid.id, valid);
    return valid;
  }

  for (const adapter of initial) register(adapter);

  function get(id) {
    const adapter = adapters.get(String(id || "").toLowerCase());
    if (!adapter) throw new Error(`unknown provider '${id}'`);
    return adapter;
  }

  // Only providers switched on are named: an error line lands in a transcript, and a disabled
  // provider appears nowhere but the setting that enables it.
  const list = () => [...adapters.values()];
  const enabledIds = (config) => enabledProviderIds(config, { list }).join(", ") || "none enabled";

  function identity(adapter, model, config, allowDisabled) {
    // The shipped config.default.json disables every provider, so a fresh install's first
    // refusal is this one — it must carry the same way out the roots refusal does, or the
    // new install meets "disabled" with no route to /swarm:swarm setup.
    if (!allowDisabled && !adapter.enabled(config)) {
      throw new Error(
        `provider '${adapter.id}' is disabled — run /swarm:swarm setup to choose the providers swarm may ` +
        `dispatch to, or set providers.${adapter.id}.enabled to true in ~/.swarm/config.json`,
      );
    }
    return { provider: adapter.id, model };
  }

  function resolve(task, { config = {}, allowDisabled = false } = {}) {
    const authoredModel = task?.model;
    if (typeof authoredModel !== "string" || !authoredModel.trim()) throw new Error("provider resolution requires a non-empty model");
    const malformed = modelShapeProblem(authoredModel);
    if (malformed) throw new Error(malformed);
    const model = authoredModel.trim();
    if (typeof task.provider !== "string" || !task.provider.trim()) {
      throw new Error(
        `model '${model}' has no "provider" — every leaf names one and nothing is inferred. ` +
        `Add "provider" beside "model" (registered: ${enabledIds(config)})`
      );
    }
    const wanted = task.provider.trim().toLowerCase();
    if (!adapters.has(wanted)) throw new Error(`unknown provider '${task.provider}' (registered: ${enabledIds(config)})`);
    return identity(get(task.provider), model, config, allowDisabled);
  }

  return {
    register,
    get,
    list,
    resolve,
    capability(provider, name) {
      if (!PROVIDER_CAPABILITIES.has(name)) throw new Error(`unknown provider capability '${name}'`);
      return get(provider).capabilities[name] || null;
    },
  };
}
