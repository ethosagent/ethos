// Task 2.4b: an ACP coding agent working for a mission passes the same grant decision as the mission's
// own tool calls (enforcer: createMissionAcpGate over decideMissionCall, act/acp-gate.ts). The order
// against the personality's deny rules is pinned in packages/wiring/src/__tests__/mission-acp-gate-order.test.ts.

import { describe, expect, it } from 'vitest';
import {
  createMissionAcpGate,
  type MissionAcpAnswer,
  type MissionAcpRequest,
} from '../act/acp-gate';
import { MissionActGuard } from '../act/guard';
import { STATIC_TOOL_META } from '../act/tool-meta';
import { charterDoc, OPEN_CONSTITUTION, yamlOf } from './fixtures';
import { runnerSetup } from './runner-fixtures';

const KIND_TOOLS: Record<string, string[]> = {
  read: ['read_file'],
  edit: ['write_file', 'patch_file'],
  delete: ['terminal', 'write_file'],
  execute: ['terminal'],
};
const OPTIONS = [
  { optionId: 'allow', kind: 'allow_once' },
  { optionId: 'deny', kind: 'reject_once' },
];
const req = (over: Partial<MissionAcpRequest> = {}): MissionAcpRequest => ({
  jobId: 'job1',
  toolCallId: 'tc1',
  options: OPTIONS,
  ...over,
});
const ALLOWED: MissionAcpAnswer = { outcome: 'selected', optionId: 'allow' };
const REFUSED: MissionAcpAnswer = { outcome: 'selected', optionId: 'deny' };

async function setup(level: 0 | 1 = 1, forJob: (id: string) => string | null = () => 'm1') {
  const s = runnerSetup();
  await s.activate(
    yamlOf(charterDoc({ id: 'm1', level, grant: {}, workspace: { provider: 'e2b' } })),
    'm1',
  );
  const guard = new MissionActGuard({
    store: s.store,
    charters: s.service,
    constitution: async () => OPEN_CONSTITUTION,
    posture: async () => ({ ok: true }),
    maxAvailableLevel: 4,
    now: () => new Date('2026-12-02T00:00:00Z'),
    timeZone: () => 'UTC',
  });
  const innerCalls: MissionAcpRequest[] = [];
  const inner = async (r: MissionAcpRequest): Promise<MissionAcpAnswer> => {
    innerCalls.push(r);
    return ALLOWED;
  };
  const gate = createMissionAcpGate({
    guard,
    meta: STATIC_TOOL_META,
    audit: s.audit,
    missionForJob: forJob,
    ethosToolsFor: (r) => (r.kind ? (KIND_TOOLS[r.kind] ?? []) : []),
  })(inner);
  const blocked = () => s.store.events.filter((e) => e.kind === 'tool_blocked');
  return { s, gate, innerCalls, blocked };
}

describe('createMissionAcpGate', () => {
  it('a call inside the grant reaches the inner gate', async () => {
    const { gate, innerCalls, blocked } = await setup();
    expect(await gate(req({ kind: 'read', toolName: 'Read', rawInput: { path: 'a.ts' } }))).toEqual(
      ALLOWED,
    );
    expect(await gate(req({ kind: 'execute', rawInput: { command: 'pnpm test' } }))).toEqual(
      ALLOWED,
    );
    expect(innerCalls).toHaveLength(2);
    expect(blocked()).toHaveLength(0);
  });

  it('a call out of grant gets the agent reject option and ONE tool_blocked event', async () => {
    const { gate, innerCalls, blocked } = await setup();
    const answer = await gate(
      req({ kind: 'execute', toolName: 'Bash', rawInput: { command: 'git push origin main' } }),
    );
    expect(answer).toEqual(REFUSED);
    expect(innerCalls).toEqual([]);
    expect(blocked()).toHaveLength(1);
    const ev = blocked()[0];
    expect(ev?.actor).toBe('mission:m1');
    expect(JSON.parse(ev?.payloadJson ?? '{}')).toMatchObject({
      tool: 'Bash',
      code: 'use_mission_tool',
      gate: 'acp',
    });
  });

  it('every Ethos tool the kind maps to must be allowed (delete is terminal and write_file)', async () => {
    const { gate, innerCalls } = await setup();
    // No readable command for the terminal reading of `delete`: refused, not guessed.
    expect(await gate(req({ kind: 'delete', rawInput: { path: 'old.ts' } }))).toEqual(REFUSED);
    expect(await gate(req({ kind: 'delete', rawInput: { command: 'rm old.ts' } }))).toEqual(
      ALLOWED,
    );
    expect(innerCalls).toHaveLength(1);
  });

  it('an unmapped kind is classified by the agent tool name; an unknown name is refused', async () => {
    const { gate, blocked } = await setup();
    expect(await gate(req({ kind: 'other', toolName: 'frobnicate' }))).toEqual(REFUSED);
    expect(JSON.parse(blocked()[0]?.payloadJson ?? '{}')).toMatchObject({
      code: 'tool_unclassified',
    });
    expect(await gate(req({ toolName: 'read_file' }))).toEqual(ALLOWED);
  });

  it('a mission that is not actionable refuses everything', async () => {
    const { s, gate, innerCalls } = await setup();
    s.machine.transition(
      'm1',
      { state: 'paused', pausedReason: { code: 'owner_paused', message: 'p' } },
      'web:admin',
    );
    expect(await gate(req({ kind: 'read' }))).toEqual(REFUSED);
    expect(innerCalls).toEqual([]);
  });

  it('level 0 executes nothing', async () => {
    const { gate } = await setup(0);
    expect(await gate(req({ kind: 'read' }))).toEqual(REFUSED);
  });

  it('a job that is not a mission goal goes straight to the inner gate', async () => {
    const { gate, innerCalls, blocked } = await setup(1, () => null);
    expect(await gate(req({ kind: 'execute', rawInput: { command: 'git push' } }))).toEqual(
      ALLOWED,
    );
    expect(innerCalls).toHaveLength(1);
    expect(blocked()).toHaveLength(0);
  });

  it('fails closed: a throwing resolver or guard refuses, and a refusal never throws', async () => {
    const throwing = await setup(1, () => {
      throw new Error('boom');
    });
    expect(await throwing.gate(req({ kind: 'read' }))).toEqual(REFUSED);
    expect(throwing.innerCalls).toEqual([]);
    const { s } = await setup();
    const gate = createMissionAcpGate({
      guard: {
        check: async () => {
          throw new Error('guard down');
        },
      },
      meta: STATIC_TOOL_META,
      audit: s.audit,
      missionForJob: () => 'm1',
      ethosToolsFor: () => ['read_file'],
    })(async () => ALLOWED);
    expect(await gate(req({ kind: 'read' }))).toEqual(REFUSED);
    const code = JSON.parse(
      s.store.events.filter((e) => e.kind === 'tool_blocked').at(-1)?.payloadJson ?? '{}',
    ).code;
    expect(code).toBe('gate_error');
  });

  it('with no reject option offered the answer is cancelled, never an invented id', async () => {
    const { gate } = await setup();
    const answer = await gate(
      req({
        kind: 'execute',
        rawInput: { command: 'git push' },
        options: [{ optionId: 'allow', kind: 'allow_once' }],
      }),
    );
    expect(answer).toEqual({ outcome: 'cancelled' });
  });
});
