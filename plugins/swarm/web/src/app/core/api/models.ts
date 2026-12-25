// Re-export the Rust-generated API contract (`models.generated.ts`).
// Zero hand-typed API response interfaces live here — edit `serve/api_types*.rs`
// and regenerate with `SWARM_UPDATE_TS_TYPES=1 cargo test --lib ts_bindings_are_up_to_date`.

import type {
  UsageLimit as GeneratedUsageLimit,
  UsageSnapshot,
} from './models.generated';

export type {
  CostBest,
  CostRawRow,
  CostResponse,
  CostSection,
  CostSectionRow,
  CoverageSummary,
  LeaderEntry,
  LeaderGroup,
  LeafAnswer,
  LeafCitations,
  LeafDetail,
  PerfCell,
  PerfCoverageGrid,
  PerfFilters,
  PerfOverallRow,
  PerfRank,
  PerfReportAspect,
  PerfResponse,
  PerfViews,
  ReliabilityRow,
  RunAnswers,
  RunDetail,
  RunSummary,
  RunTemplate,
  RunTotals,
  RunsResponse,
  TaskRow,
  TokenCounts,
  UsageSnapshot,
} from './models.generated';

export type UsageLimit = Partial<Omit<GeneratedUsageLimit, 'percent'>> & {
  percent: number;
};

export type UsageEntry = Partial<Omit<UsageSnapshot, 'provider' | 'limits'>> & {
  provider: string;
  asOf?: string | null;
  limits?: UsageLimit[];
};

export interface UsageResponse {
  usages?: UsageEntry[];
  errors?: Record<string, string>;
}
