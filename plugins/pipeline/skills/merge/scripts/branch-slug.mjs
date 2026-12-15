import { loadPipelineConfig } from "../../../src/pipeline-config.mjs";
import { PIPELINE_DEFAULTS } from "../../../src/config-defaults.mjs";

// A session branch is created under one of the pipeline's session-branch types.
// `session_branch_types` supplies the prefixes stripped here. Target-branch
// warning prefixes (`recognised_branch_types`) are not session prefixes.
function sessionBranchPrefixes(_config) {
  const cfg = _config ?? loadPipelineConfig();
  const configured = cfg?.session_branch_types;
  const types = (configured && configured.length)
    ? configured
    : PIPELINE_DEFAULTS.session_branch_types;
  return types
    .map((type) => String(type).trim().replace(/\/+$/, ""))
    .filter(Boolean)
    .map((type) => `${type}/`);
}

export function sessionBranchFeature(branch, _config) {
  const s = String(branch ?? "");
  for (const prefix of sessionBranchPrefixes(_config)) {
    if (s.startsWith(prefix)) return s.slice(prefix.length);
  }
  return s;
}

export function branchSlug(branch, _config) {
  return sessionBranchFeature(branch, _config);
}
