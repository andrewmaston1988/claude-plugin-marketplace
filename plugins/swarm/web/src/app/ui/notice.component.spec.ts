import { Component } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { expect, it, vi } from 'vitest';
import { NoticeComponent } from './notice.component';

@Component({
  imports: [NoticeComponent],
  template: `
    <swarm-notice heading="In two places" text="Remove one." [page]="true"><ul><li>C:/a</li></ul></swarm-notice>
    <swarm-notice heading="Could not load" text="No answer." action="Try again" (act)="again()" />
  `,
})
class HostComponent {
  readonly again = vi.fn();
}

it('says what happened, holds what it is given, and offers its action', () => {
  const fixture = TestBed.createComponent(HostComponent);
  fixture.detectChanges();
  const el: HTMLElement = fixture.nativeElement;
  expect([el.querySelector('h1')?.textContent, el.querySelector('h2')?.textContent]).toEqual(['In two places', 'Could not load']);
  expect(el.querySelector('li')?.textContent).toBe('C:/a');
  const buttons = el.querySelectorAll('button');
  expect([...buttons].map((b) => b.textContent)).toEqual(['Try again']);
  buttons[0].click();
  expect(fixture.componentInstance.again).toHaveBeenCalledOnce();
});
