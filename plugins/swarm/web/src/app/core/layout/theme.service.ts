import { DOCUMENT, Injectable, effect, inject, signal } from '@angular/core';

export type Theme = 'dark' | 'light';
/** index.html reads the saved choice under this name before the first paint. */
export const THEME_KEY = 'swarm-theme';

@Injectable({ providedIn: 'root' })
export class ThemeService {
  private readonly doc = inject(DOCUMENT);
  readonly theme = signal<Theme>(this.stored());

  constructor() {
    effect(() => {
      const theme = this.theme();
      const root = this.doc.documentElement;
      root.dataset['theme'] = theme;
      const head = getComputedStyle(root).getPropertyValue('--head').trim();
      if (head) this.doc.querySelector('meta[name=theme-color]')?.setAttribute('content', head);
      try {
        localStorage.setItem(THEME_KEY, theme);
      } catch {
        // Private browsing can refuse storage; the choice then lasts for this visit.
      }
    });
  }

  toggle(): void {
    this.theme.update((t) => (t === 'dark' ? 'light' : 'dark'));
  }

  private stored(): Theme {
    return this.doc.documentElement.dataset['theme'] === 'light' ? 'light' : 'dark';
  }
}
