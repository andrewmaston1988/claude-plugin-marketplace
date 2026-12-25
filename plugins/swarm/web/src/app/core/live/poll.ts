import { Signal } from '@angular/core';
import { toObservable } from '@angular/core/rxjs-interop';
import { Observable, distinctUntilChanged, interval, switchMap } from 'rxjs';

export const MIN_POLL_MS = 5000;
/** For the runs themselves, which change while someone watches. */
export const MIN_LIVE_POLL_MS = 1000;

export function pollEvery(msSignal: Signal<number>, minMs = MIN_POLL_MS): Observable<number> {
  return toObservable(msSignal).pipe(
    distinctUntilChanged(),
    switchMap((ms) => interval(Math.max(minMs, ms))),
  );
}
