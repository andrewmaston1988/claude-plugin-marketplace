import { TestBed } from '@angular/core/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { JsonViewerComponent } from './json-viewer.component';

describe('JsonViewerComponent', () => {
  afterEach(() => TestBed.resetTestingModule());

  const draw = (value: unknown) => {
    const fixture = TestBed.createComponent(JsonViewerComponent);
    fixture.componentRef.setInput('value', value);
    fixture.detectChanges();
    return { fixture, el: fixture.nativeElement as HTMLElement };
  };

  it('folds each object in a list under the text that says what it is', () => {
    const { el } = draw([{ file: 'a.rs', finding: 'Counts twice' }, { file: 'b.rs' }]);
    expect([...el.querySelectorAll('summary')].map((s) => s.textContent)).toEqual(['Counts twice', 'b.rs']);
    expect(el.querySelector('details')?.open).toBe(false);
  });

  it('shows the rest of a long list when asked', () => {
    const { fixture, el } = draw(Array.from({ length: 20 }, (_, i) => `line ${i}`));
    expect(el.querySelectorAll('li')).toHaveLength(6);
    el.querySelector('button')?.click();
    fixture.detectChanges();
    expect(el.querySelectorAll('li')).toHaveLength(20);
  });
});
