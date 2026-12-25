import { describe, expect, it } from 'vitest';
import { PROVIDER_KEY, agoText, baseModel, claimText, fmtMult, fmtScore, fmtTok, modelLabel, whenText, workTokens } from './format';

describe('format', () => {
  it('counts input, output and what was written to the cache, never what was read from it', () => {
    expect(workTokens(null)).toBe(0);
    expect(workTokens(4200)).toBe(4200);
    expect(workTokens({ input: 100, output: 50, cacheCreation: 25, cacheRead: 99999 })).toBe(175);
    expect(workTokens({ total: 500 })).toBe(500);
  });

  it('writes tokens, multiples and ages short, and a short dash for nothing', () => {
    expect([1_500_000, 14_200, 0].map(fmtTok)).toEqual(['1.5M', '14k', '–']);
    expect([2.34, 12.4, null].map(fmtMult)).toEqual(['2.3×', '12×', '–']);
    expect([8.5, null].map(fmtScore)).toEqual(['8.50', '–']);
    expect(agoText(1000, 31_000)).toBe('30s ago');
  });

  it('names a day only when it is not today, and a date only when it is over a week ago', () => {
    const at = (day: number) => new Date(2026, 11, day, 19, 6).getTime();
    expect([25, 24, 12].map((day) => whenText(at(day), at(25)))).toEqual(['19:06', 'Thu 19:06', '12 Dec, 19:06']);
  });

  it('knows a provider by any of its names', () => {
    expect(['anthropic', 'Claude', 'openai'].map(PROVIDER_KEY)).toEqual(['claude', 'claude', 'codex']);
  });

  it("keeps the date of a model where models are compared, and drops a cloud model's on an agent", () => {
    const models = ['mimo-v2.6-pro:cloud', 'flash:1017-cloud', 'flash:1017', 'glm-cloud', 'claude-opus-5-6'];
    expect(models.map(modelLabel)).toEqual(['mimo-v2.6-pro', 'flash:1017', 'flash:1017', 'glm', 'claude-opus-5-6']);
    expect(models.map(baseModel)).toEqual(['mimo-v2.6-pro', 'flash', 'flash:1017', 'glm', 'claude-opus-5-6']);
    expect(claimText("95% of flash:1017-cloud's score at 50% of its cost")).toBe("95% of flash:1017's score at 50% of its cost");
  });
});
