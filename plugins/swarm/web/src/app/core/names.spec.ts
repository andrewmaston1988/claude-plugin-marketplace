import { describe, expect, it } from 'vitest';
import { runTitle } from './names';

describe('names', () => {
  it('drops commits and the first run number, and keeps a later one', () => {
    expect(runTitle('review-tutorial-and-handler-2d8fbb4-bbd9526-1')).toBe('Review tutorial and handler');
    expect(runTitle('perf-audit-review-fix-2')).toBe('Perf audit review fix, run 2');
    expect(runTitle('review-plan-swarm-answer-templates-my2aizd2-1')).toBe('Review plan swarm answer templates');
    expect(runTitle('review-plan-job-topology-mxhhhswc-1')).toBe('Review plan job topology');
    expect(runTitle('review-plan-home-mxpapxmj-1')).toBe('Review plan home');
    expect(runTitle('maintain-platform-1')).toBe('Maintain platform');
    expect(runTitle('haiku-5-5-implement-1')).toBe('Haiku 5 5 implement');
    expect(runTitle('review-review-coherence-depth-1')).toBe('Review coherence depth');
  });

  it('never leaves a run without a name', () => {
    expect(runTitle('2d8fbb4-1')).toBe('2d8fbb4-1');
  });

  it('takes only the last part before the run number for a time, and never a time to come', () => {
    expect(runTitle('review02-build-check-1')).toBe('Review02 build check');
    expect(runTitle('build-review02-1')).toBe('Build review02');
    expect(runTitle('my2aizd2-build-check-1')).toBe('My2aizd2 build check');
  });
});
