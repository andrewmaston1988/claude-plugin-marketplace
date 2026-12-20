export interface TokenCounts {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheCreation?: number;
  cacheWrite?: number;
  total?: number;
}

export interface RunSummary {
  project: string;
  name: string;
  group?: string;
  groupLabel?: string;
  active: boolean;
  aborted?: boolean;
  stopped?: boolean;
  startedMs: number;
  mtimeMs: number;
  finishedMs?: number | null;
  abortedMs?: number | null;
  stoppedMs?: number | null;
  durationMs?: number | null;
  byState: Record<string, number>;
  leaves?: number;
  total?: number;
  waves?: number;
  tokens?: number | TokenCounts | null;
  costText?: string;
  providers?: string[];
  providerTokens?: Record<string, number>;
  providersRunning?: string[];
  quiet?: boolean;
  quietMaxSecs?: number | null;
  hasDigest?: boolean;
  rootLabel?: string;
}

export interface RunsResponse {
  runs: RunSummary[];
  finishedTotals: Record<string, number>;
  clockMs: number;
  uiPollMs: number;
  usagePollMs: number;
  statsPollMs: number;
  grading: boolean;
}

export interface TaskRow {
  id: string;
  state: string;
  kind?: string;
  provider?: string;
  runner?: string;
  model?: string;
  depth?: number;
  after?: string[];
  dependsOn?: string[];
  feeds?: string[];
  forEach?: boolean;
  noSplit?: boolean;
  startedMs?: number | null;
  finishedMs?: number | null;
  durationMs?: number | null;
  lastEventMs?: number | null;
  quietMs?: number | null;
  quiet?: boolean;
  tokens?: number | TokenCounts | null;
  costText?: string;
  numTurns?: number;
  turns?: number;
  activity?: string;
  summary?: string;
  error?: string;
  parent?: string | null;
  coverage?: { present: number; mustRead: number };
  missing?: string[];
}

export interface RunDetail {
  project: string;
  name: string;
  groupLabel?: string;
  costText?: string;
  startedMs: number;
  finishedMs?: number | null;
  abortedMs?: number | null;
  stoppedMs?: number | null;
  durationMs?: number | null;
  digestPath?: string | null;
  reportPath?: string | null;
  reportHtmlPath?: string | null;
  tasks: TaskRow[];
  totals?: { byState?: Record<string, number>; tokens?: number | TokenCounts };
  byState?: Record<string, number>;
  tokens?: number | TokenCounts;
  quietWarnMs?: number;
}

export interface LeafCitations {
  checked?: number;
  drifted?: number;
  refuted?: number;
}

export interface LeafDetail {
  id: string;
  authored?: boolean;
  prompt?: string;
  output?: unknown;
  text?: string;
  error?: string;
  costText?: string;
  tokens?: TokenCounts;
  turns?: number;
  numTurns?: number;
  citations?: LeafCitations | string[];
  files?: string[];
  superseded?: boolean;
  [key: string]: unknown;
}

export interface PerfCell {
  model: string;
  aspect?: string;
  n: number;
  weighted?: number | null;
  mean?: number | null;
  wrong?: number | null;
  wtds?: Record<string, number>;
  pitch?: string | null;
  provisional?: boolean;
  supersededBy?: string | null;
}

export interface ReliabilityRow {
  model: string;
  total: number;
  infra?: number;
  byOutcome: Record<string, number>;
}

export interface LeaderGroup {
  aspect: string;
  top: Array<{ model: string; weighted?: number | null; n: number; provisional?: boolean }>;
}

export interface PerfOverallRow {
  model: string;
  combined?: number | null;
  n: number;
  wtds?: Record<string, number>;
  provisional?: boolean;
  superseded?: boolean;
  supersededBy?: string | null;
  providers?: string[];
}

export interface PerfReportAspect {
  aspect: string;
  universal?: boolean;
  cells: PerfCell[];
}

export interface CostRawRow {
  provider: string;
  model: string;
  unit?: string;
  costDomain?: string;
  value?: number | null;
  baseModel?: string;
  mult?: number | null;
  multiplier?: number | null;
  coins?: number | null;
  band?: string;
  source?: string;
  evidence?: string;
  window?: string;
  measuredRequests?: number;
  requests?: number;
  unmeasured?: boolean;
  supersededBy?: string | null;
}

export interface CostSectionRow {
  provider: string;
  model: string;
  value: number | null;
  multiplier: number | null;
  coins: number | null;
  weighted: number | null;
  n: number;
  provisional: boolean;
  unmeasured: boolean;
  onFrontier: boolean;
  dominatedBy?: string | null;
  measuredRequests: number | null;
  evidence: string | null;
}

export interface CostSection {
  provider: string;
  hasGraded: boolean;
  allUnmeasured: boolean;
  leadScore?: number | null;
  best: {
    model: string;
    weighted: number | null;
    multiplier: number | null;
    coins: number | null;
    scorePctOfLead: number | null;
    claim: string;
  } | null;
  rows: CostSectionRow[];
}

export interface CostResponse {
  grading?: boolean;
  bands?: number | number[];
  cloudSuffix?: string;
  valueMargin?: number;
  rows?: CostRawRow[];
  sections?: CostSection[];
}

export interface PerfResponse {
  grading?: boolean;
  aspects: string[];
  domains?: string[];
  universals?: string[];
  lines?: number;
  priorWeight?: number;
  rows?: unknown[];
  filters?: { domain?: string | null; model?: string | null; aspect?: string | null };
  overall?: PerfOverallRow[];
  report?: PerfReportAspect[];
  rank?: { position: number; of: number } | null;
  views?: {
    coverage?: { aspects: string[]; models: string[]; cells: PerfCell[] };
    reliability?: ReliabilityRow[];
    leaders?: LeaderGroup[];
    cost?: CostResponse;
  };
}

export interface UsageLimit {
  kind?: string;
  percent: number;
  resetsAt?: string | null;
  scope?: string | null;
  window?: string | null;
}

export interface UsageEntry {
  provider: string;
  state?: string;
  provenance?: string;
  reason?: string | null;
  retryAfter?: string | null;
  fetchedAt?: number | null;
  asOf?: string | null;
  refresh?: string | null;
  limits?: UsageLimit[];
}

export interface UsageResponse {
  usages?: UsageEntry[];
  errors?: Record<string, string>;
}
