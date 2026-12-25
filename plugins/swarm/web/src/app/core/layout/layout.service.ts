import { Injectable, OnDestroy, signal } from '@angular/core';

/** The width at which the styles change too (`$desktop`). */
export const DESKTOP_QUERY = '(min-width: 68.75em)';

@Injectable({ providedIn: 'root' })
export class LayoutService implements OnDestroy {
  private readonly mq =
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia(DESKTOP_QUERY)
      : null;

  readonly isDesktop = signal<boolean>(this.mq?.matches ?? false);

  private readonly onChange = (e: MediaQueryListEvent): void => {
    this.isDesktop.set(e.matches);
  };

  constructor() {
    this.mq?.addEventListener('change', this.onChange);
  }

  ngOnDestroy(): void {
    this.mq?.removeEventListener('change', this.onChange);
  }
}
