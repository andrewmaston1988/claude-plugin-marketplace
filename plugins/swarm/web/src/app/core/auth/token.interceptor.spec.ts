import { HttpClient, provideHttpClient, withInterceptors } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { describe, expect, it } from 'vitest';
import { tokenInterceptor } from './token.interceptor';
import { TokenService } from './token.service';

describe('tokenInterceptor', () => {
  it('appends ?t= to /api requests when token is set', () => {
    TestBed.configureTestingModule({
      providers: [
        { provide: TokenService, useValue: { token: 'secret-123', withToken: (u: string) => u } },
        provideHttpClient(withInterceptors([tokenInterceptor])),
        provideHttpClientTesting(),
      ],
    });
    const http = TestBed.inject(HttpClient);
    const ctrl = TestBed.inject(HttpTestingController);

    http.get('/api/runs').subscribe();
    const req = ctrl.expectOne('/api/runs?t=secret-123');
    expect(req.request.params.get('t')).toBe('secret-123');
    req.flush({ runs: [] });
    ctrl.verify();
  });

  it('leaves non-API requests untouched', () => {
    TestBed.configureTestingModule({
      providers: [
        { provide: TokenService, useValue: { token: 'secret-123', withToken: (u: string) => u } },
        provideHttpClient(withInterceptors([tokenInterceptor])),
        provideHttpClientTesting(),
      ],
    });
    const http = TestBed.inject(HttpClient);
    const ctrl = TestBed.inject(HttpTestingController);

    http.get('/swarm-32.png').subscribe();
    const req = ctrl.expectOne('/swarm-32.png');
    expect(req.request.params.has('t')).toBe(false);
    req.flush({});
    ctrl.verify();
  });
});
