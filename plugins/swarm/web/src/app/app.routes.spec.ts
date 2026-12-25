import { TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import { expect, it } from 'vitest';
import { routes } from './app.routes';

it('sends an old link to a step on to its run', async () => {
  TestBed.configureTestingModule({ providers: [provideRouter(routes)] });
  const router = TestBed.inject(Router);
  await router.navigateByUrl('/run/demo/one/node/build');
  expect(router.url).toBe('/run/demo/one');
});
