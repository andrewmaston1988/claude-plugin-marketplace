import { Injectable, inject, signal } from '@angular/core';
import { Subscription, catchError, map, merge, of } from 'rxjs';
import { CostResponse, PerfResponse, UsageEntry, UsageResponse } from '../core/api/models';
import { SwarmApiService } from '../core/api/swarm-api.service';
import { loadError } from '../core/load-error';

const CACHE_PREFIX = 'swarm.cache:';
const TTL_MS = 60_000;
const USAGE_STALE_MS = 300_000;

interface CacheEntry<T> {
  data: T;
  at: number;
}

function normalizeProviderName(p: string | undefined): string {
  if (!p) return '';
  return p.toLowerCase() === 'anthropic' ? 'claude' : p;
}

function normalizeHeldData<T>(path: string, data: T): T {
  if (path === '/api/usage' && data && typeof data === 'object' && Array.isArray((data as UsageResponse).usages)) {
    const resp = data as UsageResponse;
    return {
      ...resp,
      usages: resp.usages!.map((u) => ({ ...u, provider: normalizeProviderName(u.provider) })),
    } as T;
  }
  if (path === '/api/cost' && data && typeof data === 'object' && Array.isArray((data as CostResponse).rows)) {
    const resp = data as CostResponse;
    return {
      ...resp,
      rows: resp.rows!.map((r) => ({ ...r, provider: normalizeProviderName(r.provider) })),
    } as T;
  }
  return data;
}

function markHeldStale(resp: UsageResponse, heldAt: number): UsageResponse {
  if (Date.now() - heldAt < USAGE_STALE_MS || !resp.usages) return resp;
  return {
    ...resp,
    usages: resp.usages.map((u) => (u.state === 'ok' ? { ...u, state: 'stale' } : u)),
  };
}

function readStorage<T>(path: string): CacheEntry<T> | null {
  if (typeof localStorage === 'undefined') return null;
  try {
    const raw = localStorage.getItem(`${CACHE_PREFIX}${path}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { data?: T; at?: number };
    if (!parsed || parsed.data === undefined) return null;
    return { data: normalizeHeldData(path, parsed.data), at: parsed.at ?? 0 };
  } catch {
    return null;
  }
}

function evictOldestCacheKey(): boolean {
  if (typeof localStorage === 'undefined') return false;
  let oldestKey: string | null = null;
  let oldestAt = Infinity;
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i);
    if (!k || !k.startsWith(CACHE_PREFIX)) continue;
    try {
      const parsed = JSON.parse(localStorage.getItem(k) ?? '{}') as { at?: number };
      const at = typeof parsed.at === 'number' ? parsed.at : 0;
      if (at < oldestAt) {
        oldestAt = at;
        oldestKey = k;
      }
    } catch {
      oldestKey = k;
      break;
    }
  }
  if (oldestKey) {
    localStorage.removeItem(oldestKey);
    return true;
  }
  return false;
}

function writeStorage<T>(path: string, data: T): void {
  if (typeof localStorage === 'undefined') return;
  const payload = JSON.stringify({ data, at: Date.now() });
  try {
    localStorage.setItem(`${CACHE_PREFIX}${path}`, payload);
  } catch {
    if (evictOldestCacheKey()) {
      try {
        localStorage.setItem(`${CACHE_PREFIX}${path}`, payload);
      } catch {
        // ignore quota/private-mode errors
      }
    }
  }
}

@Injectable({ providedIn: 'root' })
export class AnalyticsState {
  private readonly api = inject(SwarmApiService);

  readonly perf = signal<PerfResponse | null>(null);
  readonly perfLoading = signal<boolean>(false);
  readonly perfError = signal<string | null>(null);
  /** The kind of work `perf` is for; empty for all of it. */
  readonly perfDomain = signal('');
  /** The kind of work last asked for. */
  readonly perfWantedDomain = signal('');
  private perfWanted = '';
  private perfFetchedAt = 0;
  private perfKey = '';
  private perfInFlightKey: string | null = null;

  readonly cost = signal<CostResponse | null>(null);
  readonly costLoading = signal<boolean>(false);
  readonly costError = signal<string | null>(null);
  private costFetchedAt = 0;
  private costInFlight = false;

  readonly usage = signal<UsageResponse | null>(null);
  readonly usageLoading = signal<boolean>(false);
  readonly usageError = signal<string | null>(null);
  readonly refreshingProviders = signal<ReadonlySet<string>>(new Set());
  private usageFetchedAt = 0;
  private usageInFlight = false;
  private usageSub: Subscription | null = null;

  constructor() {
    if (typeof localStorage !== 'undefined') {
      try {
        localStorage.removeItem('swarm.usage');
      } catch {
        // ignore storage errors
      }
    }
    const cachedPerf = readStorage<PerfResponse>('/api/perf');
    if (cachedPerf) {
      this.perf.set(cachedPerf.data);
      this.perfFetchedAt = cachedPerf.at;
      this.perfKey = '|';
    }
    const cachedCost = readStorage<CostResponse>('/api/cost');
    if (cachedCost) {
      this.cost.set(cachedCost.data);
      this.costFetchedAt = cachedCost.at;
    }
    const cachedUsage = readStorage<UsageResponse>('/api/usage');
    if (cachedUsage) {
      this.usage.set(markHeldStale(cachedUsage.data, cachedUsage.at));
      this.usageFetchedAt = cachedUsage.at;
    }
  }

  loadPerf(domain?: string, model?: string, force = false): void {
    const key = `${domain ?? ''}|${model ?? ''}`;
    if (key !== this.perfWanted) this.perfError.set(null);
    this.perfWanted = key;
    this.perfWantedDomain.set(domain ?? '');
    if (!force && this.perf() && this.perfKey === key && Date.now() - this.perfFetchedAt < TTL_MS) return;
    if (this.perfInFlightKey === key) return;
    this.perfInFlightKey = key;
    if (!this.perf()) this.perfLoading.set(true);
    this.api
      .getPerf(domain, model)
      .pipe(
        catchError((err: unknown) => {
          if (this.perfWanted === key) this.perfError.set(loadError(err));
          return of(null);
        }),
      )
      .subscribe((data) => {
        if (this.perfInFlightKey === key) this.perfInFlightKey = null;
        if (this.perfWanted !== key) return;
        this.perfLoading.set(false);
        if (!data) return;
        this.perf.set(data);
        this.perfDomain.set(domain ?? '');
        this.perfKey = key;
        this.perfFetchedAt = Date.now();
        if (!domain && !model) writeStorage('/api/perf', data);
        this.perfError.set(null);
      });
  }

  loadCost(force = false): void {
    const now = Date.now();
    if (!force && this.cost() && now - this.costFetchedAt < TTL_MS) return;
    if (this.costInFlight) return;
    this.costInFlight = true;
    if (!this.cost()) this.costLoading.set(true);
    this.api
      .getCost()
      .pipe(
        catchError((err: unknown) => {
          this.costError.set(loadError(err));
          this.costLoading.set(false);
          this.costInFlight = false;
          return of(null);
        }),
      )
      .subscribe((data) => {
        this.costInFlight = false;
        if (!data) return;
        const normalized = normalizeHeldData('/api/cost', data);
        this.cost.set(normalized);
        this.costFetchedAt = Date.now();
        writeStorage('/api/cost', normalized);
        this.costError.set(null);
        this.costLoading.set(false);
      });
  }

  loadUsage(force = false): void {
    const now = Date.now();
    if (!force && this.usage() && now - this.usageFetchedAt < TTL_MS) return;
    if (this.usageInFlight) return;
    this.usageInFlight = true;
    this.usageSub?.unsubscribe();
    if (!this.usage()) this.usageLoading.set(true);

    this.usageSub = this.api
      .getUsage({ cached: true })
      .pipe(
        catchError((err: unknown) => {
          this.usageError.set(loadError(err));
          this.usageLoading.set(false);
          this.usageInFlight = false;
          this.refreshingProviders.set(new Set());
          return of(null);
        }),
      )
      .subscribe((cachedData) => {
        if (!cachedData) return;
        const normalized = normalizeHeldData('/api/usage', cachedData);
        this.usage.set(normalized);
        this.usageError.set(null);
        this.usageLoading.set(false);
        writeStorage('/api/usage', normalized);

        const providers = [...new Set((normalized.usages ?? []).map((u) => u.provider).filter(Boolean))];
        if (providers.length === 0) {
          this.usageInFlight = false;
          this.usageFetchedAt = Date.now();
          this.refreshingProviders.set(new Set());
          return;
        }

        this.refreshingProviders.set(new Set(providers));
        const streams = providers.map((provider) =>
          this.api.getUsage({ provider }).pipe(
            map((res) => ({ provider, entry: res.usages?.[0] ?? null })),
            catchError(() => of({ provider, entry: null as UsageEntry | null })),
          ),
        );

        this.usageSub = merge(...streams).subscribe({
          next: ({ provider, entry }) => {
            if (entry) {
              const normEntry: UsageEntry = { ...entry, provider: normalizeProviderName(entry.provider) };
              const cur = this.usage();
              const list = [...(cur?.usages ?? [])];
              const idx = list.findIndex((u) => u.provider === normEntry.provider);
              if (idx >= 0) list[idx] = normEntry;
              else list.push(normEntry);
              const updated: UsageResponse = { ...(cur ?? {}), usages: list };
              this.usage.set(updated);
              writeStorage('/api/usage', updated);
            }
            this.refreshingProviders.update((prev) => {
              const next = new Set(prev);
              next.delete(provider);
              return next;
            });
          },
          complete: () => {
            this.usageInFlight = false;
            this.usageFetchedAt = Date.now();
            this.refreshingProviders.set(new Set());
          },
        });
      });
  }
}
