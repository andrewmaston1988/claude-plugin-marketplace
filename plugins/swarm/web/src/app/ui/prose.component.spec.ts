import { TestBed } from '@angular/core/testing';
import { expect, it } from 'vitest';
import lists from '../testing/markdown-lists.json';
import { ProseComponent } from './prose.component';

/** The tags and text alone, without what Angular adds to them. */
function plain(node: Node): string {
  if (node.nodeType === Node.TEXT_NODE) return node.textContent!.trim() && node.textContent!;
  const inside = [...node.childNodes].map(plain).filter(Boolean).join('');
  if (!(node instanceof HTMLElement)) return '';
  const start = node.getAttribute('start');
  const tag = node.localName;
  return `<${tag}${start ? ` start="${start}"` : ''}>${inside}</${tag}>`;
}

// `md_to_html.rs` draws the same lists on the digest and report pages, and its tests read this file too.
it.each(lists)('draws $markdown as the document pages do', async ({ markdown, html }) => {
  const fixture = TestBed.createComponent(ProseComponent);
  fixture.componentRef.setInput('text', markdown);
  await fixture.whenStable();
  expect([...fixture.nativeElement.childNodes].map(plain).join('')).toBe(html);
});
