// Task 2.4b: workspace.coding_agent names a registered ACP runner (enforcer: resolveMissionCodingAgent,
// act/posture.ts). Refused at save (preflightMission's codingAgentRegistered probe) and paused at
// the next tick when the runner is gone.

import type { Mission, MissionCharter } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import {
  BUILTIN_CODING_AGENT,
  DEFAULT_CODING_AGENT,
  resolveMissionCodingAgent,
} from '../act/posture';
import { parseCharter } from '../charter';
import { MissionRunner } from '../runner';
import { charterDoc, fakeProbes, makeService, OPEN_CONSTITUTION, OWNER, yamlOf } from './fixtures';
import { runnerSetup } from './runner-fixtures';

const registry = (...names: string[]) => ({ has: (n: string) => names.includes(n) });
const l1 = (id: string, workspace: Record<string, unknown> = {}) =>
  yamlOf(charterDoc({ id, level: 1, grant: {}, workspace: { provider: 'e2b', ...workspace } }));

describe('resolveMissionCodingAgent', () => {
  it('the default is claude', () => {
    const parsed = parseCharter(yamlOf(charterDoc({ id: 'm1' })));
    if (!parsed.ok) throw new Error('charter');
    expect(parsed.charter.workspace?.coding_agent).toBe('claude');
    expect(DEFAULT_CODING_AGENT).toBe('claude');
    expect(resolveMissionCodingAgent(parsed.charter, registry('claude'))).toEqual({
      ok: true,
      name: 'claude',
    });
    expect(resolveMissionCodingAgent({}, registry('claude'))).toEqual({ ok: true, name: 'claude' });
  });

  it('a name no runner has is coding_agent_unknown', () => {
    expect(
      resolveMissionCodingAgent({ workspace: { coding_agent: 'codex' } }, registry('claude')),
    ).toEqual({
      ok: false,
      code: 'coding_agent_unknown',
      name: 'codex',
    });
    expect(
      resolveMissionCodingAgent({ workspace: { coding_agent: 'codex' } }, registry('codex')),
    ).toEqual({
      ok: true,
      name: 'codex',
    });
  });
});

describe('the built-in coder (ethos)', () => {
  it('is accepted before the registry lookup, and the default stays claude', () => {
    expect(BUILTIN_CODING_AGENT).toBe('ethos');
    expect(DEFAULT_CODING_AGENT).toBe('claude');
    expect(resolveMissionCodingAgent({ workspace: { coding_agent: 'ethos' } }, registry())).toEqual(
      { ok: true, name: 'ethos' },
    );
    expect(resolveMissionCodingAgent({}, registry())).toMatchObject({ ok: false });
  });

  it('level 1 saves with coding_agent ethos though no runner of that name is registered', async () => {
    const svc = makeService({
      probes: fakeProbes({ codingAgentRegistered: async (n: string) => n === 'claude' }),
    }).service;
    const r = await svc.save({ yaml: l1('e1', { coding_agent: 'ethos' }), actor: OWNER });
    expect(r.ok).toBe(true);
  });
});

describe('save refuses an unknown coding agent', () => {
  const service = (known: string[]) =>
    makeService({
      probes: fakeProbes({ codingAgentRegistered: async (n: string) => known.includes(n) }),
    }).service;

  it('level 1 with an unregistered runner is refused with coding_agent_unknown', async () => {
    const r = await service(['claude']).save({
      yaml: l1('m1', { coding_agent: 'codex' }),
      actor: OWNER,
    });
    expect(r).toMatchObject({ ok: false, code: 'coding_agent_unknown' });
    expect(!r.ok && r.message).toContain('codex');
  });

  it('a registered runner and the default save', async () => {
    const svc = service(['claude', 'codex']);
    expect((await svc.save({ yaml: l1('a', { coding_agent: 'codex' }), actor: OWNER })).ok).toBe(
      true,
    );
    expect((await svc.save({ yaml: l1('b'), actor: OWNER })).ok).toBe(true);
  });

  it('level 0 runs no coding agent, so an unknown name is not refused', async () => {
    const yaml = yamlOf(charterDoc({ id: 'z', level: 0, workspace: { coding_agent: 'codex' } }));
    expect((await service(['claude']).save({ yaml, actor: OWNER })).ok).toBe(true);
  });

  it('no registry probe wired: save does not guess', async () => {
    const svc = makeService().service;
    expect((await svc.save({ yaml: l1('m1', { coding_agent: 'codex' }), actor: OWNER })).ok).toBe(
      true,
    );
  });
});

describe('MissionRunner.tick when the runner is removed after save', () => {
  it('pauses with a reason, a state_changed event and a report owed to the owner (FYI)', async () => {
    const s = runnerSetup();
    await s.activate(l1('m1'), 'm1');
    const planned: Array<{ id: string; state: string }> = [];
    const known = new Set(['claude']);
    const runner = new MissionRunner({
      store: s.store,
      machine: s.machine,
      audit: s.audit,
      charters: s.service,
      constitution: async () => OPEN_CONSTITUTION,
      goals: { create: async () => ({ id: 'g' }) },
      estimateUsd: () => 1,
      onError: () => {},
      posture: async () => ({ ok: true }),
      codingAgents: { has: (n) => known.has(n) },
      reporter: {
        plan: async (m: Mission, _c: Pick<MissionCharter, 'delivery'>) => {
          planned.push({ id: m.id, state: m.state });
          return null;
        },
        run: async () => null,
      },
    });
    expect((await runner.tick()).missions[0]).toMatchObject({ outcome: 'idle' });
    expect(s.store.getMission('m1')?.state).toBe('active');

    known.delete('claude'); // the runner disappears after save
    const second = await runner.tick();
    expect(second.missions[0]).toMatchObject({
      id: 'm1',
      outcome: 'paused_charter',
      code: 'coding_agent_unknown',
    });
    const row = s.store.getMission('m1');
    expect(row).toMatchObject({ state: 'paused', pausedReasonCode: 'charter_invalid' });
    expect(row?.pausedReason).toContain('coding_agent_unknown');
    expect(row?.pausedReason).toContain('claude');
    const moved = s.store.events.filter((e) => e.kind === 'state_changed').at(-1);
    expect(moved?.payloadJson).toContain('coding_agent_unknown');
    // The paused mission owes the owner a report for the move; the reporter is asked to plan it.
    expect(planned.at(-1)).toEqual({ id: 'm1', state: 'paused' });
  });

  it('a level 0 mission is not checked', async () => {
    const s = runnerSetup();
    await s.activate(yamlOf(charterDoc({ id: 'm1', level: 0 })), 'm1');
    const runner = new MissionRunner({
      store: s.store,
      machine: s.machine,
      audit: s.audit,
      charters: s.service,
      constitution: async () => OPEN_CONSTITUTION,
      goals: { create: async () => ({ id: 'g' }) },
      estimateUsd: () => 1,
      onError: () => {},
      codingAgents: registry(),
    });
    await runner.tick();
    expect(s.store.getMission('m1')?.state).toBe('active');
  });
});
