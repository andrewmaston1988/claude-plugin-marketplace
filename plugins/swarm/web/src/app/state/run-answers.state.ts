import { Injectable, OnDestroy, inject, signal } from '@angular/core';
import { Subscription, catchError, defer, of, switchMap, timer } from 'rxjs';
import { RunAnswers } from '../core/api/models';
import { SwarmApiService } from '../core/api/swarm-api.service';
import { MIN_LIVE_POLL_MS } from '../core/live/poll';
import { HeldAnswer, readAnswer } from '../core/template/template-run';
import { EstateState } from './estate.state';

/** The server refuses a request whose headers pass 8 KB; the ids travel in its first line. */
const IDS_PER_REQUEST = 4000;
const TRIES = 3;

interface Wanted {
  id: string;
  attempt: string;
}

/** The answers of one run's finished agents, each fetched once. Provided by the component that shows them. */
@Injectable()
export class RunAnswersState implements OnDestroy {
  private readonly api = inject(SwarmApiService);
  private readonly estate = inject(EstateState);

  private wanted: readonly Wanted[] = [];
  private readonly tries = new Map<string, number>();
  private asking: Subscription | null = null;

  readonly answers = signal<ReadonlyMap<string, HeldAnswer>>(new Map());

  want(project: string, name: string, wanted: readonly Wanted[]): void {
    this.wanted = wanted;
    if (!this.asking) this.ask(project, name);
  }

  ngOnDestroy(): void {
    this.asking?.unsubscribe();
  }

  private triesOf({ id, attempt }: Wanted): number {
    return this.tries.get(`${id} ${attempt}`) ?? 0;
  }

  /** The ones asked for least, as many as one request can carry. */
  private batch(): Wanted[] {
    const missing = this.wanted.filter((w) => this.answers().get(w.id)?.attempt !== w.attempt && this.triesOf(w) < TRIES);
    const fewest = Math.min(...missing.map((w) => this.triesOf(w)));
    let room = IDS_PER_REQUEST;
    const batch: Wanted[] = [];
    for (const w of missing.filter((m) => this.triesOf(m) === fewest)) {
      room -= encodeURIComponent(w.id).length + 1;
      if (room < 0 && batch.length) break;
      batch.push(w);
    }
    return batch;
  }

  private ask(project: string, name: string, failed = false): void {
    const first = this.batch();
    if (!first.length) {
      this.asking = null;
      return;
    }
    let batch = first;
    const again = failed || this.triesOf(first[0]) > 0;
    this.asking = timer(again ? Math.max(MIN_LIVE_POLL_MS, this.estate.uiPollMs()) : 0)
      .pipe(
        switchMap(() =>
          // A failed request says nothing about any answer, so it costs none of them a try: an outage ends.
          defer(() => {
            batch = this.batch();
            return batch.length ? this.api.getAnswers(project, name, batch.map((w) => w.id)) : of({ answers: {} });
          }).pipe(catchError(() => of(null))),
        ),
      )
      .subscribe((reply) => {
        if (reply) this.keep(batch, reply.answers);
        this.ask(project, name, !reply);
      });
  }

  private keep(batch: readonly Wanted[], stored: RunAnswers['answers']): void {
    const answers = new Map(this.answers());
    for (const w of batch) {
      const answer = stored[w.id];
      if (answer) answers.set(w.id, { ...readAnswer(answer), attempt: w.attempt });
      else this.tries.set(`${w.id} ${w.attempt}`, this.triesOf(w) + 1);
    }
    this.answers.set(answers);
  }
}
