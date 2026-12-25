import { HttpClient, HttpParams } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { Observable } from 'rxjs';
import { expandQuery } from '../live/live-math';
import {
  CostResponse,
  LeafDetail,
  PerfResponse,
  RunAnswers,
  RunDetail,
  RunTemplate,
  RunsResponse,
  UsageResponse,
} from './models';

@Injectable({ providedIn: 'root' })
export class SwarmApiService {
  private readonly http = inject(HttpClient);

  getRuns(expanded: Iterable<string> = []): Observable<RunsResponse> {
    return this.http.get<RunsResponse>(`/api/runs${expandQuery(expanded)}`);
  }

  getRun(project: string, name: string): Observable<RunDetail> {
    return this.http.get<RunDetail>(
      `/api/runs/${encodeURIComponent(project)}/${encodeURIComponent(name)}`,
    );
  }

  getTemplate(project: string, name: string): Observable<RunTemplate> {
    return this.http.get<RunTemplate>(
      `/api/runs/${encodeURIComponent(project)}/${encodeURIComponent(name)}/template`,
    );
  }

  getAnswers(project: string, name: string, ids: readonly string[]): Observable<RunAnswers> {
    return this.http.get<RunAnswers>(
      `/api/runs/${encodeURIComponent(project)}/${encodeURIComponent(name)}/answers`,
      { params: new HttpParams().set('ids', ids.join(',')) },
    );
  }

  getLeaf(project: string, name: string, leafId: string): Observable<LeafDetail> {
    return this.http.get<LeafDetail>(
      `/api/runs/${encodeURIComponent(project)}/${encodeURIComponent(name)}/leaves/${encodeURIComponent(leafId)}`,
    );
  }

  getPerf(domain?: string, model?: string): Observable<PerfResponse> {
    let params = new HttpParams();
    if (domain) params = params.set('domain', domain);
    if (model) params = params.set('model', model);
    return this.http.get<PerfResponse>('/api/perf', { params });
  }

  getCost(): Observable<CostResponse> {
    return this.http.get<CostResponse>('/api/cost');
  }

  getUsage(opts?: { cached?: boolean; provider?: string }): Observable<UsageResponse> {
    let params = new HttpParams();
    if (opts?.cached) params = params.set('cached', '1');
    if (opts?.provider) params = params.set('provider', opts.provider);
    return this.http.get<UsageResponse>('/api/usage', { params });
  }
}
