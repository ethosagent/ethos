// Pins the YOLO decision table of `MissionAutoDecider.answer` (extensions/mission-runner/src/yolo.ts):
// under YOLO every call the shared gate allows is allowed and every refusal stays a refusal, each with
// a `decision` row by `mission:auto` (via `mission_yolo`, a policy id, the reasoning), and no row of
// the table ever opens an owner question or parks an item. The same calls in standard mode are the
// contrast: the ones the owner would be asked about are `asked`.

import type { BeforeToolCallPayload } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { type World, world } from './question-fixtures';

type Row = {
  name: string;
  tool: string;
  args: Record<string, unknown>;
  yolo: { verdict: 'allow' | 'refuse'; why?: string; policy: string };
  standard: 'allow' | 'asked' | 'refuse';
};

const TABLE: Row[] = [
  {
    name: 'a class named in the grant',
    tool: 'pr_open',
    args: { repo: 'acme/app' },
    yolo: { verdict: 'allow', policy: 'yolo.call.in_grant' },
    standard: 'allow',
  },
  {
    name: 'workspace (terminal)',
    tool: 'terminal',
    args: { command: 'rm -rf build' },
    yolo: { verdict: 'allow', policy: 'yolo.call.in_grant' },
    standard: 'asked',
  },
  {
    name: 'no class (sandbox-local effect none)',
    tool: 'run_code',
    args: { code: '1+1' },
    yolo: { verdict: 'allow', policy: 'yolo.call.in_grant' },
    standard: 'asked',
  },
  {
    name: 'out of grant',
    tool: 'pr_open',
    args: { repo: 'other/x' },
    yolo: { verdict: 'refuse', why: 'out_of_grant', policy: 'yolo.call.out_of_grant' },
    standard: 'refuse',
  },
  {
    name: 'above the level (spend at level 1)',
    tool: 'spend_tool',
    args: { usd: 999 },
    yolo: { verdict: 'refuse', why: 'above_level', policy: 'yolo.call.out_of_grant' },
    standard: 'refuse',
  },
  {
    name: 'an irreversible class the grant lacks',
    tool: 'pay',
    args: { usd: 1 },
    yolo: { verdict: 'refuse', policy: 'yolo.call.out_of_grant' },
    standard: 'refuse',
  },
  {
    name: 'a tool with no declared effect',
    tool: 'mystery_tool',
    args: {},
    yolo: { verdict: 'refuse', why: 'tool_unclassified', policy: 'yolo.call.out_of_grant' },
    standard: 'refuse',
  },
];

const decisions = (w: World) =>
  w.h.store
    .listEvents('m1')
    .filter((e) => e.kind === 'decision')
    .map((e) => ({ actor: e.actor, p: JSON.parse(e.payloadJson) as Record<string, unknown> }))
    // Only the decider's rows (adopting the item writes its own decision).
    .filter((d) => d.p.gate === 'approval');

describe('the YOLO decision table (MissionAutoDecider.answer)', () => {
  for (const row of TABLE) {
    it(`${row.name}: ${row.yolo.verdict} under YOLO, recorded, never asked`, async () => {
      const w = world('yolo', { itemOf: async () => 'item-a' });
      w.addAdopted('item-a');
      const got = await w.decider.answer(w.call(row.tool, row.args), 'flagged');
      expect(got.verdict).toBe(row.yolo.verdict);
      if (row.yolo.why !== undefined) expect(got).toMatchObject({ why: row.yolo.why });
      const rows = decisions(w);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.actor).toBe('mission:auto');
      expect(rows[0]?.p).toMatchObject({
        verdict: row.yolo.verdict,
        mode: 'yolo',
        policy: row.yolo.policy,
        via: 'mission_yolo',
        reasoning: 'flagged',
      });
      expect(w.questions.open('m1')).toEqual([]);
      expect(w.h.store.listEvents('m1').some((e) => e.kind === 'question')).toBe(false);
      expect(w.h.store.listBacklog('m1', 'parked')).toEqual([]);
    });

    it(`${row.name}: ${row.standard} in standard mode`, async () => {
      const w = world('standard', { itemOf: async () => 'item-a' });
      w.addAdopted('item-a');
      const got = await w.decider.answer(w.call(row.tool, row.args), 'flagged');
      expect(got.verdict).toBe(row.standard);
    });
  }

  it('a session that is not a mission passes in both modes, with no row', async () => {
    for (const mode of ['yolo', 'standard'] as const) {
      const w = world(mode);
      const call = {
        sessionId: 'cli:1',
        toolName: 'terminal',
        args: { command: 'ls' },
      } as unknown as BeforeToolCallPayload;
      expect(await w.decider.answer(call, 'r')).toEqual({ verdict: 'pass' });
      expect(decisions(w)).toEqual([]);
    }
  });
});
