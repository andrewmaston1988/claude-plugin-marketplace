// AUTO-GENERATED from Rust via ts-rs (`serve::api_types`). Do not edit by hand.
// Regenerate: SWARM_UPDATE_TS_TYPES=1 cargo test --manifest-path plugins/swarm/rust/Cargo.toml --lib ts_bindings_are_up_to_date

export type CoverageSummary = { status: string, required: number, read: number, missed: Array<string>, retried?: boolean, warning?: string, shortWarning?: string, };

export type UsageLimit = { kind: string, percent: number, resetsAt: string | null, scope: string | null, window: string | null, };

export type UsageSnapshot = { provider: string, state: string, provenance: string, reason: string | null, retryAfter: number | null, fetchedAt: number | null, lastSeen: number | null, cookiePath: string | null, refresh: string | null, limits: Array<UsageLimit>, };

export type UsageResponse = { usages: Array<UsageSnapshot>, errors: { [key in string]?: string }, };
