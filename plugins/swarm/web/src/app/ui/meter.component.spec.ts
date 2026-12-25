import { TestBed } from '@angular/core/testing';
import { expect, it } from 'vitest';
import { MeterComponent } from './meter.component';

it('fills the bar as far as it is told, in the colour it is told', async () => {
  const fixture = TestBed.createComponent(MeterComponent);
  fixture.componentRef.setInput('percent', 37);
  await fixture.whenStable();
  const host: HTMLElement = fixture.nativeElement;
  expect([host.className, host.querySelector('i')!.style.width]).toEqual(['ok', '37%']);
  fixture.componentRef.setInput('tone', 'bad');
  await fixture.whenStable();
  expect(host.className).toBe('bad');
});
