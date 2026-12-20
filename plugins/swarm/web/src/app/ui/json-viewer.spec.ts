import { TestBed } from '@angular/core/testing';
import { describe, expect, it } from 'vitest';
import { JsonViewerComponent, splitJson } from './json-viewer.component';

describe('JsonViewerComponent & splitJson', () => {
  it('splits fenced JSON blocks from prose', () => {
    const chunks = splitJson('Intro\n```json\n{"a":1}\n```\nOutro');
    expect(chunks).toHaveLength(3);
    expect(chunks[0]).toEqual({ kind: 'text', text: 'Intro' });
    expect(chunks[1]).toEqual({ kind: 'json', value: { a: 1 } });
    expect(chunks[2]).toEqual({ kind: 'text', text: 'Outro' });
  });

  it('renders recursive dl.jo and ol.ja trees', () => {
    TestBed.configureTestingModule({ imports: [JsonViewerComponent] });
    const fixture = TestBed.createComponent(JsonViewerComponent);
    fixture.componentRef.setInput('value', { name: 'alpha', items: [1, 2] });
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    expect(el.querySelector('dl.jo')).not.toBeNull();
    expect(el.querySelector('ol.ja')).not.toBeNull();
    expect(el.textContent).toContain('alpha');
  });
});
