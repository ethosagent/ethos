// Task 2.3b: a hardline command (and a command substitution) is refused on a YOLO mission and the
// decider never sees it. Enforcer: `createDangerPredicate` in packages/wiring/src/danger-predicate.ts
// (hardlineReason returns before missionAsk); the seam's own pin is danger-predicate-mission-ask.test.ts.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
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

  it.each(['process_start', 'run_tests', 'lint'])(
    'a hardline command through %s refuses on a YOLO mission in manual and smart mode',
    async (tool) => {
      for (const mode of ['manual', 'smart'] as const) {
        const { decider, appended } = setup({ mode: 'yolo', level: 4 });
        const answer = vi.fn(decider.answer);
        const predicate = predicateOf(decider, [tool], {
          getPersonality: () => person(mode),
          smartApprove: async () => ({ decision: 'approve', reason: 'fine' }),
          missionAsk: answer,
        });
        const result = await predicate(call(tool, { command: 'rm -rf /' }));
        expect(result).toEqual(expect.stringMatching(/./));
        expect(result).not.toMatch(/^out of mission grant/);
        expect(answer).not.toHaveBeenCalled();
        expect(appended).toEqual([]);
      }
    },
  );

  it('the other createApprovalDangerPredicate callers never pass missionAsk', () => {
    // Enforcer: only `wireUnattendedApprovalGate` forwards it (apps/ethos/src/unattended-approval-gate.ts);
    // a remote-sender, web, card or terminal surface must not answer a call from a mission grant.
    const root = resolve(__dirname, '../../../..');
    const callers = [
      'apps/ethos/src/commands/gateway-approval.ts',
      'apps/ethos/src/commands/mcp.ts',
      'apps/ethos/src/commands/serve-loop.ts',
      'apps/ethos/src/terminal-approval.ts',
      'apps/desktop/src/main/serve.ts',
    ];
    for (const file of callers) {
      expect(readFileSync(resolve(root, file), 'utf8'), file).not.toContain('missionAsk');
    }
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
