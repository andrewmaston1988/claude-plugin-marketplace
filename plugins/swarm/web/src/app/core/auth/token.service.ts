import { Injectable } from '@angular/core';

@Injectable({ providedIn: 'root' })
export class TokenService {
  readonly token: string | null = this.readInitialToken();

  private readInitialToken(): string | null {
    if (typeof window === 'undefined') return null;
    const raw = new URLSearchParams(window.location.search).get('t');
    return raw && raw.length > 0 ? raw : null;
  }

  /** Appends `?t=<token>` (or `&t=<token>`) when an access token is active. */
  withToken(url: string): string {
    if (!this.token) return url;
    const sep = url.includes('?') ? '&' : '?';
    return `${url}${sep}t=${encodeURIComponent(this.token)}`;
  }
}
