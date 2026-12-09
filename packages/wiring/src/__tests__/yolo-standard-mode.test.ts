// Fable review fixes for 2.3b. Enforcer: yolo.ts `MissionAutoDecider.answer` / `.reviewerDenied`;
// the predicate consult points are pinned in packages/wiring/src/__tests__/danger-predicate-mission-ask.test.ts.
import { describe, expect, it } from 'vitest';
import { call, predicateOf, setup } from './yolo-fixtures';

describe('standard mode never auto-allows shell or irreversible calls (S1, S2)', () => {
  it.each([
    ['terminal', { command: 'rm -rf ./src' }],
    ['run_tests', { command: 'pnpm test' }],
    ['lint', {}],
  ])(
    'standard + %s passes (the workspace class is covered unconditionally)',
    async (tool, args) => {
      const { decider } = setup({ mode: 'standard' });
      expect(await decider.answer(call(tool, args), 'r')).toEqual({ verdict: 'pass' });
      expect(await predicateOf(decider, [tool])(call(tool, args))).toBe(
        `${tool} requires explicit approval`,
      );
    },
  );

  it('standard + process_start is refused host_process, never asked (it acts on the HOST registry)', async () => {
    const { decider } = setup({ mode: 'standard' });
    expect(
      await decider.answer(call('process_start', { command: 'node server.js' }), 'r'),
    ).toMatchObject({ verdict: 'refuse' });
  });

  it('yolo + terminal is unchanged: allowed in grant and logged', async () => {
    const { decider, appended } = setup({ mode: 'yolo' });
    expect(await decider.answer(call('terminal', { command: 'rm -rf ./src' }), 'r')).toEqual({
      verdict: 'allow',
    });
    expect(appended).toHaveLength(1);
    expect(appended[0]?.actor).toBe('mission:auto');
  });

  it('standard + an L4 payment within hardline_allowed passes (D12: ask the owner once)', async () => {
    const { decider } = setup({
      mode: 'standard',
      level: 4,
      grant: { hardline_allowed: [{ class: 'payment', max_usd: 100 }] },
    });
    expect(await decider.answer(call('pay', { usd: 50 }), 'r')).toEqual({ verdict: 'pass' });
  });

  it('standard + a named-grant class (pr_open in grant) is still allowed', async () => {
    const { decider } = setup({ mode: 'standard' });
    expect(await decider.answer(call('pr_open', { repo: 'acme/site' }), 'r')).toEqual({
      verdict: 'allow',
    });
  });
});

describe('standard mode audit trail (S3)', () => {
  it('a standard allow appends a decision as mission:<id> with mode standard', async () => {
    const { decider, appended } = setup({ mode: 'standard' });
    await decider.answer(
      call('pr_open', { repo: 'acme/site' }),
      'pr_open requires explicit approval',
    );
    expect(appended).toHaveLength(1);
    expect(appended[0]).toMatchObject({
      missionId: 'habit-coach',
      kind: 'decision',
      actor: 'mission:habit-coach',
    });
    expect(appended[0]?.payload).toMatchObject({
      verdict: 'allow',
      mode: 'standard',
      tool: 'pr_open',
      class: 'pr_open',
      gate: 'approval',
    });
  });

  it('a standard allow whose decision cannot be recorded is refused', async () => {
    const { decider } = setup({ mode: 'standard', auditThrows: true });
    expect(await decider.answer(call('pr_open', { repo: 'acme/site' }), 'r')).toEqual({
      verdict: 'refuse',
      why: 'decision_not_recorded',
    });
  });

  it('a standard pass appends a decision verdict pass; a failed write still passes', async () => {
    const { decider, appended } = setup({ mode: 'standard' });
    expect(await decider.answer(call('terminal', { command: 'ls' }), 'why')).toEqual({
      verdict: 'pass',
    });
    expect(appended).toHaveLength(1);
    expect(appended[0]?.actor).toBe('mission:habit-coach');
    expect(appended[0]?.payload).toMatchObject({
      verdict: 'pass',
      mode: 'standard',
      class: 'workspace',
    });
    const broken = setup({ mode: 'standard', auditThrows: true });
    expect(await broken.decider.answer(call('terminal', { command: 'ls' }), 'why')).toEqual({
      verdict: 'pass',
    });
  });

  it('a standard refusal is not logged as a decision', async () => {
    const { decider, appended } = setup({ mode: 'standard' });
    await decider.answer(call('pr_open', { repo: 'evil/site' }), 'r');
    expect(appended).toEqual([]);
  });

  it('a non-mission session writes nothing', async () => {
    const { decider, appended } = setup({ mode: 'standard' });
    await decider.answer(call('terminal', {}, 'cli:1'), 'r');
    expect(appended).toEqual([]);
  });
});

describe('decision payload is clipped (S4)', () => {
  it('a 200k target and a 100k reason are clipped; verdict, code and class survive', async () => {
    const { decider, appended } = setup({ mode: 'yolo' });
    await decider.answer(call('pr_open', { repo: 'x'.repeat(200_000) }), 'R'.repeat(100_000));
    const p = appended[0]?.payload as Record<string, unknown>;
    expect(p.verdict).toBe('refuse');
    expect(p.code).toBe('out_of_grant');
    expect(p.class).toBe('pr_open');
    expect(String(p.target).length).toBe(200);
    expect(String(p.tool).length).toBeLessThanOrEqual(200);
    expect(String(p.reasoning).length).toBe(500);
  });
});

describe('reviewer deny is logged as actor reviewer (S5)', () => {
  it('appends decision verdict deny, actor reviewer, for a mission session', async () => {
    const { decider, appended } = setup();
    await decider.reviewerDenied(call('terminal', { command: 'curl x' }), 'exfiltration');
    expect(appended).toHaveLength(1);
    expect(appended[0]).toMatchObject({
      missionId: 'habit-coach',
      kind: 'decision',
      actor: 'reviewer',
    });
    expect(appended[0]?.payload).toMatchObject({
      verdict: 'deny',
      tool: 'terminal',
      reasoning: 'exfiltration',
      gate: 'approval',
    });
  });

  it('is a no-op for a non-mission session and swallows audit errors', async () => {
    const { decider, appended } = setup();
    await decider.reviewerDenied(call('terminal', {}, 'cli:1'), 'x');
    expect(appended).toEqual([]);
    const broken = setup({ auditThrows: true });
    await expect(broken.decider.reviewerDenied(call('terminal'), 'x')).resolves.toBeUndefined();
  });
});
