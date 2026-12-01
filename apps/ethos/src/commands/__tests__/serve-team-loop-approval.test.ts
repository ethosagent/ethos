import { describe, expect, it } from 'vitest';
import { readServeSources } from './serve-sources';

// A team loop has its own hook and tool registries, so the web approval modal
// must ask with a predicate built over THAT loop. Pinned at the source because
// `runServe` cannot run under vitest; the predicate's behaviour is pinned in
// packages/wiring/src/__tests__/approval-seams.entry-points.test.ts.
describe('serve.ts — team loop approval predicate', () => {
  it('createTeamLoop hands the team loop its own predicate', () => {
    expect(readServeSources()).toContain('dangerPredicate: buildTeamDangerPredicate(team, config)');
  });

  it('buildTeamDangerPredicate builds over team.loop with the team approver', () => {
    expect(readServeSources()).toMatch(
      /buildServeDangerPredicate\(\s*team\.loop,\s*team\.personalities,\s*config,\s*team\.executionPostureFor,\s*team\.usageMeter,\s*team\.approverDecision,\s*\)/,
    );
  });
});
