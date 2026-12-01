// Shared judgeCheck stubs for goal-runner tests (not a *.test.ts, so vitest
// does not collect it).

export const passJudge = async () => ({ pass: true, evidence: 'ok' });

export const failJudge =
  (evidence = 'fail') =>
  async () => ({ pass: false, evidence });
