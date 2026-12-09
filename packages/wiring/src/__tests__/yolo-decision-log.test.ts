// Task 2.3b: MissionAutoDecider.answer/.decide. Enforcer: yolo.ts `MissionAutoDecider`; the predicate
// consult points are pinned in packages/wiring/src/__tests__/danger-predicate-mission-ask.test.ts.
import { MissionAutoDecider } from '@ethosagent/mission-runner';
import { describe, expect, it } from 'vitest';
import { call, predicateOf, setup } from './yolo-fixtures';

const IN_GRANT = { repo: 'acme/site' };
const OUT_OF_GRANT = { repo: 'evil/site' };

describe('MissionAutoDecider (YOLO)', () => {
  it('YOLO allow appends decision with actor mission:auto, reasoning and alternatives', async () => {
    const { decider, appended } = setup();
    const result = await predicateOf(decider, ['pr_open'])(call('pr_open', IN_GRANT));
    expect(result).toBeNull();
    expect(appended).toHaveLength(1);
    const [row] = appended;
    expect(row).toMatchObject({
      missionId: 'habit-coach',
      kind: 'decision',
      actor: 'mission:auto',
    });
    expect(row?.payload).toMatchObject({
      verdict: 'allow',
      tool: 'pr_open',
      class: 'pr_open',
      target: 'github:acme/site',
      reasoning: 'pr_open requires explicit approval',
    });
    expect(row?.payload.alternatives).toEqual(['refuse the call', 'ask the owner']);
  });

  it('YOLO allows an unclassed sandbox-local call and logs it', async () => {
    const { decider, appended } = setup();
    expect(await predicateOf(decider, ['sandbox_tool'])(call('sandbox_tool'))).toBeNull();
    expect(appended.map((a) => a.actor)).toEqual(['mission:auto']);
  });

  it('out of grant refuses with the fixed text, and YOLO logs the refusal', async () => {
    const { decider, appended } = setup();
    const result = await predicateOf(decider, ['pr_open'])(call('pr_open', OUT_OF_GRANT));
    expect(result).toBe('out of mission grant: out_of_grant');
    expect(appended).toHaveLength(1);
    expect(appended[0]?.payload).toMatchObject({ verdict: 'refuse', code: 'out_of_grant' });
    expect(appended[0]?.actor).toBe('mission:auto');
  });

  it('YOLO never waits: a refusal and an allow both settle at once', async () => {
    const { decider } = setup();
    const settled = await Promise.race([
      Promise.all([
        decider.answer(call('pr_open', IN_GRANT), 'r'),
        decider.answer(call('pr_open', OUT_OF_GRANT), 'r'),
      ]),
      new Promise((r) => setTimeout(() => r('timeout'), 1000)),
    ]);
    expect(settled).toEqual([{ verdict: 'allow' }, { verdict: 'refuse', why: 'out_of_grant' }]);
  });

  it('a YOLO allow whose decision cannot be recorded is refused (fail closed)', async () => {
    const { decider } = setup({ auditThrows: true });
    expect(await predicateOf(decider, ['pr_open'])(call('pr_open', IN_GRANT))).toBe(
      'out of mission grant: decision_not_recorded',
    );
  });

  it('a YOLO refusal stays a refusal when its log write fails', async () => {
    const { decider } = setup({ auditThrows: true });
    expect(await predicateOf(decider, ['pr_open'])(call('pr_open', OUT_OF_GRANT))).toBe(
      'out of mission grant: out_of_grant',
    );
  });

  it('a call from a session that is not a mission passes', async () => {
    const { decider, appended } = setup();
    expect(await decider.answer(call('pr_open', IN_GRANT, 'cli:1'), 'r')).toEqual({
      verdict: 'pass',
    });
    expect(appended).toEqual([]);
  });

  it('decide() records one decision event as mission:auto', () => {
    const { decider, appended } = setup();
    decider.decide({
      missionId: 'habit-coach',
      tool: 'pr_open',
      verdict: 'allow',
      reasoning: 'why',
      alternatives: ['a'],
    });
    expect(appended).toHaveLength(1);
    expect(appended[0]).toMatchObject({ kind: 'decision', actor: 'mission:auto' });
  });
});

// Audit appendix A: YOLO is level-independent (`yoloActive` takes no level). At L0 the grant gate
// refuses everything (`above_level`), still logged as mission:auto; at L1+ an in-grant call is
// allowed with no question. With allowYolo off the same mission behaves as standard.
describe.each([0, 1, 2, 3, 4] as const)('MissionAutoDecider at level %i', (level) => {
  it('allowYolo on: decides without asking and logs mission:auto', async () => {
    const { decider, appended } = setup({ level, allowYolo: true });
    const r = await decider.answer(call('sandbox_tool'), 'r');
    expect(r).toEqual(
      level === 0 ? { verdict: 'refuse', why: 'above_level' } : { verdict: 'allow' },
    );
    expect(appended.map((a) => a.actor)).toEqual(['mission:auto']);
    const out = await decider.answer(call('pr_open', OUT_OF_GRANT), 'r');
    expect(out.verdict).toBe('refuse');
  });

  it('allowYolo off: behaves as standard, no mission:auto row', async () => {
    const { decider, appended } = setup({ level, allowYolo: false });
    const r = await decider.answer(call('sandbox_tool'), 'r');
    expect(r).toEqual(
      level === 0 ? { verdict: 'refuse', why: 'above_level' } : { verdict: 'pass' },
    );
    expect(appended.some((a) => a.actor === 'mission:auto')).toBe(false);
  });
});

describe('MissionAutoDecider (standard mode, or yolo not allowed)', () => {
  it('standard mode never auto-allows: an unclassed call passes and nothing is logged as mission:auto', async () => {
    const { decider, appended } = setup({ mode: 'standard' });
    expect(await decider.answer(call('sandbox_tool'), 'r')).toEqual({ verdict: 'pass' });
    expect(await predicateOf(decider, ['sandbox_tool'])(call('sandbox_tool'))).toBe(
      'sandbox_tool requires explicit approval',
    );
    expect(appended.map((a) => [a.actor, a.payload.verdict])).toEqual([
      ['mission:habit-coach', 'pass'],
      ['mission:habit-coach', 'pass'],
    ]);
  });

  it('standard mode: a call in a named-grant class is allowed and logged as the mission', async () => {
    const { decider, appended } = setup({ mode: 'standard' });
    expect(await decider.answer(call('pr_open', IN_GRANT), 'r')).toEqual({ verdict: 'allow' });
    expect(appended.map((a) => a.actor)).toEqual(['mission:habit-coach']);
  });

  it('standard mode: out of grant refuses with the fixed text and writes no mission:auto row', async () => {
    const { decider, appended } = setup({ mode: 'standard' });
    expect(await predicateOf(decider, ['pr_open'])(call('pr_open', OUT_OF_GRANT))).toBe(
      'out of mission grant: out_of_grant',
    );
    expect(appended).toEqual([]);
  });

  it('mode yolo with allowYolo false is treated as standard', async () => {
    const { decider, appended } = setup({ mode: 'yolo', allowYolo: false });
    expect(await decider.answer(call('sandbox_tool'), 'r')).toEqual({ verdict: 'pass' });
    expect(await decider.answer(call('pr_open', IN_GRANT), 'r')).toEqual({ verdict: 'allow' });
    expect(appended.some((a) => a.actor === 'mission:auto')).toBe(false);
  });

  it('answer is safe to pass unbound (arrow property)', async () => {
    const { decider } = setup();
    const { answer } = decider;
    expect(answer).toBeTypeOf('function');
    expect(decider).toBeInstanceOf(MissionAutoDecider);
    expect(await answer(call('pr_open', IN_GRANT), 'r')).toEqual({ verdict: 'allow' });
  });
});
