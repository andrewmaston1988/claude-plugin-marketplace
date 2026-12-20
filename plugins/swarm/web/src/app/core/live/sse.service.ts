import { Injectable, OnDestroy, inject, signal } from '@angular/core';
import { Observable, Subject } from 'rxjs';
import { TokenService } from '../auth/token.service';
import { reconnectDelay } from './live-math';

export type ConnectionState = 'connecting' | 'live' | 'offline';

export interface SseMessage {
  event: string;
  data: unknown;
}

@Injectable({ providedIn: 'root' })
export class SseService implements OnDestroy {
  private readonly tokens = inject(TokenService);
  private readonly eventsSubject = new Subject<SseMessage>();
  private readonly reconnectSubject = new Subject<void>();
  private source: EventSource | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private attempt = 0;
  private destroyed = false;
  private started = false;

  readonly state = signal<ConnectionState>('connecting');
  readonly lastSeenMs = signal<number | null>(null);
  readonly events$: Observable<SseMessage> = this.eventsSubject.asObservable();
  readonly reconnected$: Observable<void> = this.reconnectSubject.asObservable();

  private readonly onVisibility = (): void => {
    if (typeof document === 'undefined' || !this.started) return;
    if (document.hidden) {
      this.closeSource();
      if (this.reconnectTimer) {
        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = null;
      }
    } else {
      this.openSource(true);
    }
  };

  connect(): void {
    if (this.destroyed || this.started) return;
    this.started = true;
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', this.onVisibility);
    }
    this.openSource(false);
  }

  private openSource(notifyReconnect: boolean): void {
    if (this.destroyed || this.source || typeof EventSource === 'undefined') return;
    this.state.set('connecting');
    const es = new EventSource(this.tokens.withToken('/events'));
    this.source = es;

    es.onopen = () => {
      const wasReconnect = this.attempt > 0 || notifyReconnect;
      this.attempt = 0;
      this.state.set('live');
      this.lastSeenMs.set(Date.now());
      if (wasReconnect) this.reconnectSubject.next();
    };

    for (const evName of ['runs', 'run', 'estate', 'heartbeat']) {
      es.addEventListener(evName, (ev) => {
        this.lastSeenMs.set(Date.now());
        this.state.set('live');
        this.emit(evName, (ev as MessageEvent).data);
      });
    }

    es.onerror = () => {
      if (es.readyState === EventSource.CLOSED) {
        this.closeSource();
        this.state.set('offline');
        this.scheduleReconnect();
      } else {
        this.state.set('connecting');
      }
    };
  }

  private emit(event: string, raw: string): void {
    let data: unknown = raw;
    try {
      data = JSON.parse(raw);
    } catch {
      // raw string payload
    }
    this.eventsSubject.next({ event, data });
  }

  private scheduleReconnect(): void {
    if (this.destroyed || this.reconnectTimer) return;
    if (typeof document !== 'undefined' && document.hidden) return;
    const delay = reconnectDelay(this.attempt++);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.openSource(true);
    }, delay);
  }

  private closeSource(): void {
    if (this.source) {
      this.source.close();
      this.source = null;
    }
  }

  ngOnDestroy(): void {
    this.destroyed = true;
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.onVisibility);
    }
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.closeSource();
    this.eventsSubject.complete();
    this.reconnectSubject.complete();
  }
}
