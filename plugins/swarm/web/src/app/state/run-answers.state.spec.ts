import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, TestRequest, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RunAnswersState } from './run-answers.state';

const wanted = (ids: string[], attempt = '1/1') => ids.map((id) => ({ id, attempt }));
const POLL = 5000;

describe('RunAnswersState', () => {
  let state: RunAnswersState;
  let http: HttpTestingController;

  beforeEach(() => {
    vi.useFakeTimers();
    TestBed.configureTestingModule({ providers: [provideHttpClient(), provideHttpClientTesting(), RunAnswersState] });
    state = TestBed.inject(RunAnswersState);
    http = TestBed.inject(HttpTestingController);
  });
  afterEach(() => {
    TestBed.resetTestingModule();
    vi.useRealTimers();
  });

  /** Runs the clock on and returns the requests made meanwhile. */
  const after = (ms: number): TestRequest[] => {
    vi.advanceTimersByTime(ms);
    return http.match((r) => r.url === '/api/runs/p/r/answers');
  };
  const idsOf = (r: TestRequest) => r.request.params.get('ids')!.split(',');
  const reply = (r: TestRequest, ids = idsOf(r)) => r.flush({ answers: Object.fromEntries(ids.map((id) => [id, { ok: true, output: `from ${id}` }])) });

  it('brings fifty answers in one request, and asks no more', () => {
    const ids = Array.from({ length: 50 }, (_, i) => `agent-${i}`);
    state.want('p', 'r', wanted(ids));
    const [first, ...rest] = after(0);
    expect(rest).toEqual([]);
    expect(idsOf(first)).toEqual(ids);
    reply(first);
    expect(state.answers().get('agent-49')?.answer).toBe('from agent-49');
    state.want('p', 'r', wanted(ids));
    expect(after(POLL * 5)).toEqual([]);
  });

  it('makes a failed request again without anyone asking', () => {
    state.want('p', 'r', wanted(['a']));
    after(0)[0].flush('no', { status: 500, statusText: 'no' });
    expect(after(POLL - 1)).toEqual([]);
    reply(after(1)[0]);
    expect(state.answers().get('a')?.answer).toBe('from a');
  });

  it('splits a long list into requests the server accepts, one at a time', () => {
    const ids = Array.from({ length: 300 }, (_, i) => `a-rather-long-agent-name-for-a-copy[${i}]`);
    state.want('p', 'r', wanted(ids));
    const seen: string[] = [];
    for (let requests = after(0); requests.length; requests = after(0)) {
      expect(requests.length).toBe(1);
      expect(requests[0].request.urlWithParams.length).toBeLessThan(4200);
      seen.push(...idsOf(requests[0]));
      reply(requests[0]);
    }
    expect(seen).toEqual(ids);
  });

  it('asks three times for an answer the server does not have, then leaves it', () => {
    state.want('p', 'r', wanted(['a', 'gone']));
    reply(after(0)[0], ['a']);
    for (let i = 0; i < 2; i++) {
      const [again] = after(POLL);
      expect(idsOf(again)).toEqual(['gone']);
      reply(again, []);
    }
    expect(after(POLL * 5)).toEqual([]);
  });

  it('asks again for an agent that ran again', () => {
    state.want('p', 'r', wanted(['a']));
    reply(after(0)[0]);
    state.want('p', 'r', wanted(['a'], '2/1'));
    expect(after(0).length).toBe(1);
  });
});
