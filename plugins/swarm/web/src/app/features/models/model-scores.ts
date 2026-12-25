import { Signal, computed, effect, inject, untracked } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { PerfResponse } from '../../core/api/models';
import { pollEvery } from '../../core/live/poll';
import { gradingOn } from '../../core/scores/scores';
import { AnalyticsState } from '../../state/analytics.state';
import { EstateState } from '../../state/estate.state';

export interface ModelScores {
  /** The kind of work in the address; empty for all of it. */
  domain: Signal<string>;
  /** The scores for that kind of work, never for another. */
  perf: Signal<PerfResponse | null>;
  off: Signal<boolean>;
  error: Signal<string | null>;
  retry(): void;
}

/** Loads the scores for the kind of work in the address and keeps them fresh. Call it while a page is being made. */
export function modelScores(domain: Signal<string>): ModelScores {
  const analytics = inject(AnalyticsState);
  const estate = inject(EstateState);
  const load = (force: boolean) => analytics.loadPerf(domain(), force);
  effect(() => {
    domain();
    untracked(() => load(false));
  });
  pollEvery(estate.statsPollMs).pipe(takeUntilDestroyed()).subscribe(() => load(true));

  const off = computed(() => !gradingOn(estate.grading(), analytics.perf()));
  return {
    domain,
    off,
    perf: computed(() => (!off() && analytics.perfDomain() === domain() ? analytics.perf() : null)),
    error: computed(() => (analytics.perfWantedDomain() === domain() ? analytics.perfError() : null)),
    retry: () => load(true),
  };
}

/** The kinds of work to choose from, with the chosen one always among them. */
export function domainsOf(scores: ModelScores): string[] {
  const domain = scores.domain();
  const known = scores.perf()?.domains ?? [];
  return domain && !known.includes(domain) ? [domain, ...known] : known;
}

/** An address without the parameter gives no value at all. */
export const orEmpty = (value: string | undefined): string => value ?? '';
