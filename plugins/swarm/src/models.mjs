// Provider-declared effort capabilities and the ollama cloud-model test.

import { identityKey, OLLAMA_CLOUD_RE } from "./contracts.mjs";

// Both separators occur in the roster — discovery derives `:cloud` names from
// bare tags, and the entitlement probe matches either. Single home: the score
// store and the run-enumeration helper must agree on which leaves are gradeable.
export function isCloudModel(model) {
  return OLLAMA_CLOUD_RE.test(String(model || ""));
}

// Validate only what the model's provider has declared. An absent declaration
// cannot contradict an effort, so unknown and undeclared models pass through.
export function isValidEffort(_model, effort, declared) {
  if (effort == null) return true;
  const efforts = Array.isArray(declared) ? declared : declared?.efforts;
  return !Array.isArray(efforts) || efforts.length === 0 || efforts.includes(effort);
}

export function effortFor(task, declared) {
  return task.effort ?? declared?.defaultEffort ?? "medium";
}

export function declaredEfforts(model, provider, cache = []) {
  const entries = new Map();
  for (const row of cache || []) {
    if (!row?.model) continue;
    entries.set(identityKey(row), row);
  }
  // The fallback reaches only provider-less rows ([null, model]) — a qualified
  // row for another provider can never collide with it.
  const row = entries.get(identityKey({ model, provider })) || entries.get(identityKey({ model }));
  if (!row) return undefined;
  const declared = {};
  if (Array.isArray(row.efforts) && row.efforts.length) declared.efforts = row.efforts;
  if (typeof row.defaultEffort === "string" && row.defaultEffort.trim()) declared.defaultEffort = row.defaultEffort;
  return Object.keys(declared).length ? declared : undefined;
}
