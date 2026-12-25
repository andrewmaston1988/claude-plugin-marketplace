import { Component } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import { expect, it } from 'vitest';
import { notFirstOnTemplate, routes } from './app.routes';

@Component({ template: '' })
class BlankPage {}

it('sends an old link to a step on to its run', async () => {
  TestBed.configureTestingModule({ providers: [provideRouter(routes)] });
  const router = TestBed.inject(Router);
  await router.navigateByUrl('/run/demo/one/node/build');
  expect(router.url).toBe('/run/demo/one');
});

it('starts on the agents after a reload, and lets the template be opened from there', async () => {
  TestBed.configureTestingModule({
    providers: [provideRouter([{ path: 'run/:project/:name', component: BlankPage, canActivate: [notFirstOnTemplate] }])],
  });
  const harness = await RouterTestingHarness.create();
  const router = TestBed.inject(Router);
  await harness.navigateByUrl('/run/p/r?agent=a&view=template');
  expect(router.url).toBe('/run/p/r?agent=a');
  await harness.navigateByUrl('/run/p/r?view=template');
  expect(router.url).toBe('/run/p/r?view=template');
});
