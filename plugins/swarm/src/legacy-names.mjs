// One read-side map for the names swarm persisted before the provider was renamed
// to the product it is. Writers emit `claude`; readers accept both, so a usage
// cache or a graded row written before the rename lands in the same place as one
// written after it. This is the only home of the old strings: nothing on disk is
// rewritten, because a cache is disposable and a grade is evidence.
const LEGACY_NAMES = {
  anthropic: "claude",
  "anthropic-rate-card": "claude-rate-card",
};

export function normalizeLegacyName(value) {
  if (typeof value !== "string") return value;
  return LEGACY_NAMES[value.toLowerCase()] ?? value;
}
