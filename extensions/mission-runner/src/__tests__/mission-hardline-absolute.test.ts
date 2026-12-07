// Task 2.3b: a hardline command (and a command substitution) is refused on a YOLO mission and the
// decider never sees it. Enforcer: `createDangerPredicate` in packages/wiring/src/danger-predicate.ts
// (hardlineReason returns before missionAsk); the seam's own pin is danger-predicate-mission-ask.test.ts.
import { describe, expect, it, vi } from 'vitest';
import { call, person, predicateOf, setup } from './yolo-fixtures';

const HARDLINE = call('terminal', { command: 'rm -rf /' });
const SUBSTITUTION = call('terminal', { command: 'echo $(whoami)' });

describe('mission hardline is absolute', () => {
  it.each([
    ['manual', {}],
    ['off + allowAutoApproveDangerousTools', { allowAutoApproveDangerousTools: true }],
  ])('a hardline command still refuses on a YOLO mission (%s)', async (name, extra) => {
    const { decider, appended } = setup({ mode: 'yolo', level: 4 });
    const answer = vi.spyOn(decider, 'answer');
    const predicate = predicateOf(decider, [], {
      getPersonality: () => person(name.startsWith('off') ? 'off' : 'manual'),
      missionAsk: (p, r) => decider.answer(p, r),
      ...extra,
    });
    const result = await predicate(HARDLINE);
    expect(result).toEqual(expect.stringMatching(/./));
    expect(result).not.toMatch(/^out of mission grant/);
    expect(answer).not.toHaveBeenCalled();
    expect(appended).toEqual([]);
  });

  it('a command substitution never reaches the decider and is not auto-allowed', async () => {
    const { decider, appended } = setup({ mode: 'yolo', level: 4 });
    const answer = vi.fn(decider.answer);
    const predicate = predicateOf(decider, [], { missionAsk: answer });
    const result = await predicate(SUBSTITUTION);
    expect(result).toContain('requires explicit approval');
    expect(answer).not.toHaveBeenCalled();
    expect(appended).toEqual([]);
  });
});
