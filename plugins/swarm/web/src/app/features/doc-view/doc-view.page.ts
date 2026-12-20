import { ChangeDetectionStrategy, Component, OnDestroy, OnInit, inject, signal } from '@angular/core';
import { DomSanitizer, SafeResourceUrl } from '@angular/platform-browser';
import { ActivatedRoute } from '@angular/router';
import { Subscription } from 'rxjs';
import { TokenService } from '../../core/auth/token.service';

@Component({
  selector: 'swarm-doc-view-page',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (safeUrl(); as url) {
      <iframe class="digestframe" [src]="url" title="Run document"></iframe>
    }
  `,
})
export class DocViewPage implements OnInit, OnDestroy {
  private readonly route = inject(ActivatedRoute);
  private readonly tokens = inject(TokenService);
  private readonly sanitizer = inject(DomSanitizer);
  private sub: Subscription | null = null;

  readonly safeUrl = signal<SafeResourceUrl | null>(null);

  ngOnInit(): void {
    this.sub = this.route.paramMap.subscribe((params) => {
      const p = params.get('project') ?? '';
      const n = params.get('name') ?? '';
      const k = (this.route.snapshot.data['kind'] as 'digest' | 'report') ?? 'digest';
      const raw = this.tokens.withToken(
        `/api/runs/${encodeURIComponent(p)}/${encodeURIComponent(n)}/${k}`,
      );
      this.safeUrl.set(this.sanitizer.bypassSecurityTrustResourceUrl(raw));
    });
  }

  ngOnDestroy(): void {
    this.sub?.unsubscribe();
  }
}
