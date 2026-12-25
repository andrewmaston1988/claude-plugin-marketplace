// AUTO-GENERATED from Rust via ts-rs (`serve::api_types`). Do not edit by hand.
// Regenerate: SWARM_UPDATE_TS_TYPES=1 cargo test --manifest-path plugins/swarm/rust/Cargo.toml --lib ts_bindings_are_up_to_date

export type TokenCounts = { input?: number, output?: number, cacheRead?: number, cacheCreation?: number, cacheWrite?: number, total?: number, };

export type CoverageSummary = { status: string, required: number, read: number, missed: Array<string>, retried?: boolean, warning?: string, shortWarning?: string, };

export type RunSummary = { project: string, name: string, group?: string, groupLabel?: string, active: boolean, aborted?: boolean, stopped?: boolean, startedMs: number, mtimeMs: number, finishedMs?: number | null, abortedMs?: number | null, stoppedMs?: number | null, durationMs?: number | null, byState: Record<string, number>, leaves?: number, total?: number, waves?: number, tokens?: number | TokenCounts | null, costText?: string, providers?: Array<string>, providerTokens?: Record<string, number>, providersRunning?: Array<string>, quiet?: boolean, quietMaxSecs?: number | null, hasDigest?: boolean, hasReport?: boolean, rootLabel?: string, };

export type RunsResponse = { runs: Array<RunSummary>, finishedTotals: Record<string, number>, clockMs: number, uiPollMs: number, usagePollMs: number, statsPollMs: number, grading: boolean, };

export type TaskRow = { id: string, state: string, kind?: string, provider?: string, runner?: string, model?: string, depth?: number, after?: Array<string>, dependsOn?: Array<string>, feeds?: Array<string>, forEach?: boolean, noSplit?: boolean, startedMs?: number | null, finishedMs?: number | null, durationMs?: number | null, lastEventMs?: number | null, quietMs?: number | null, quiet?: boolean, tokens?: number | TokenCounts | null, costText?: string, numTurns?: number, turns?: number, activity?: string, summary?: string, error?: string, parent?: string, coverage?: CoverageSummary, missing?: Array<string>, };

export type RunTotals = { byState?: Record<string, number>, tokens?: number | TokenCounts, };

export type RunDetail = { project: string, name: string, groupLabel?: string, costText?: string, startedMs: number, finishedMs?: number | null, abortedMs?: number | null, stoppedMs?: number | null, durationMs?: number | null, digestPath?: string, reportPath?: string, reportHtmlPath?: string, tasks: Array<TaskRow>, totals?: RunTotals, byState?: Record<string, number>, tokens?: number | TokenCounts, quietWarnMs?: number, };

export type LeafCitations = { checked?: number, drifted?: number, refuted?: number, };

export type LeafDetail = { id: string, authored?: boolean, prompt?: string, output?: unknown, outputJson?: unknown, text?: string, error?: string, costText?: string, tokens?: TokenCounts, turns?: number, numTurns?: number, citations?: LeafCitations | string[], files?: Array<string>, superseded?: boolean, };

export type RunTemplate = { title: string, html: string, reads: Array<string>, };

export type LeafAnswer = { ok: boolean, output: unknown, error?: string, errorCode?: string, };

export type RunAnswers = { answers: Record<string, LeafAnswer>, };

export type UsageLimit = { kind: string, percent: number, resetsAt: string | null, scope: string | null, window: string | null, };

export type UsageSnapshot = { provider: string, state: string, provenance: string, reason: string | null, retryAfter: number | null, fetchedAt: number | null, lastSeen: number | null, cookiePath: string | null, refresh: string | null, limits: Array<UsageLimit>, };

export type UsageResponse = { usages: Array<UsageSnapshot>, errors: Record<string, string>, };

export type PerfCell = { model: string, aspect?: string, n: number, weighted?: number, mean?: number, wrong?: number, wtds?: { [key in string]?: number }, pitch?: string, provisional?: boolean, supersededBy?: string, };

export type ReliabilityRow = { model: string, providers: Array<string>, total: number, infra?: number, byOutcome: Record<string, number>, };

export type LeaderEntry = { model: string, weighted?: number, n: number, provisional?: boolean, };

export type LeaderGroup = { aspect: string, top: Array<LeaderEntry>, };

export type PerfOverallRow = { model: string, combined?: number, n: number, wtds?: { [key in string]?: number }, provisional?: boolean, superseded?: boolean, supersededBy?: string, providers?: Array<string>, };

export type PerfReportAspect = { aspect: string, universal?: boolean, cells: Array<PerfCell>, };

export type CostRawRow = { provider: string, model: string, unit?: string, costDomain?: string, value?: number, baseModel?: string, mult?: number, multiplier?: number, coins?: number, band?: string, source?: string, evidence?: string, window?: string, measuredRequests?: number, requests?: number, unmeasured?: boolean, supersededBy?: string, };

export type CostSectionRow = { provider: string, model: string, value: number | null, multiplier: number | null, coins: number | null, weighted: number | null, n: number, provisional: boolean, unmeasured: boolean, onFrontier: boolean, dominatedBy?: string, measuredRequests: number | null, evidence: string | null, };

export type CostBest = { model: string, weighted: number | null, multiplier: number | null, coins: number | null, scorePctOfLead: number | null, claim: string, };

export type CostSection = { provider: string, hasGraded: boolean, allUnmeasured: boolean, leadScore?: number, best: CostBest | null, rows: Array<CostSectionRow>, };

export type CostResponse = { grading?: boolean, bands?: number | number[], cloudSuffix?: string, valueMargin?: number, rows?: Array<CostRawRow>, sections?: Array<CostSection>, };

export type PerfFilters = { domain?: string, model?: string, aspect?: string, };

export type PerfRank = { position: number, of: number, };

export type PerfCoverageGrid = { aspects: Array<string>, models: Array<string>, cells: Array<PerfCell>, };

export type PerfViews = { coverage?: PerfCoverageGrid, reliability?: Array<ReliabilityRow>, leaders?: Array<LeaderGroup>, cost?: CostResponse, };

export type PerfResponse = { grading?: boolean, aspects: Array<string>, domains?: Array<string>, universals?: Array<string>, lines?: number, priorWeight?: number, rows?: unknown[], filters?: PerfFilters, overall?: Array<PerfOverallRow>, report?: Array<PerfReportAspect>, rank?: PerfRank, views?: PerfViews, };
