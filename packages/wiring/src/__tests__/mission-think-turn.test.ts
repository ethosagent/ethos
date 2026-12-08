// P3: the Think turn is a no-tools turn on the owning personality, held against the mission budget
// and settled at the turn's actual cost. Enforcers: `createMissionThinkTurn` (the hold, the drain,
// `roomAudience`, `toolsetExclude`) and `firstJsonBlock` (the answer is data, parsed later by zod).

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentEvent } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import {
  createMissionThinkTurn,
  firstJsonBlock,
  THINK_HOLD_USD,
  type ThinkTurnInput,
} from '../mission-think-turn';
import { createMissionTickLock } from '../mission-tick-lock';
import { tryAcquireMissionWriteLock } from '../mission-write-lock';

const INPUT: ThinkTurnInput = {
  missionId: 'm1',
  personalityId: 'engineer',
  kind: 'plan',
  versionId: 'v0',
  text: 'draft a plan',
};

function rig(
  events: AgentEvent[] | (() => AgentEvent[]),
  o: { refuse?: string; reserved?: string[]; throwAt?: number } = {},
) {
  const runs: Array<{ text: string; opts: Record<string, unknown> }> = [];
  const state = { drained: false };
  const holds: string[] = [...(o.reserved ?? [])];
  const calls: string[] = [];
  const turn = createMissionThinkTurn({
    loop: {
      run: (text, opts) => {
        runs.push({ text, opts: opts as unknown as Record<string, unknown> });
        const list = typeof events === 'function' ? events() : events;
        return (async function* () {
          for (const [i, e] of list.entries()) {
            if (o.throwAt === i) throw new Error('loop blew up');
            yield e;
          }
          state.drained = true;
        })();
      },
    },
    registeredTools: () => ['read_file', 'mcp__srv__lookup'],
    budget: {
      reserve: async (input) => {
        calls.push(`reserve:${input.id}:${input.usd}`);
        if (o.refuse !== undefined) {
          return { ok: false, code: o.refuse, capUsd: 1, usedUsd: 1 } as never;
        }
        holds.push(input.id ?? '');
        return { ok: true, reservation: { id: input.id } } as never;
      },
      settle: (id, usd) => {
        calls.push(`settle:${id}:${usd}`);
        return null;
      },
      release: (id) => {
        calls.push(`release:${id}`);
        return null;
      },
    },
    store: { listReservations: () => holds.map((id) => ({ id })) as never },
  });
  return { turn, runs, state, calls };
}

const answer = (json: string): AgentEvent[] => [
  { type: 'text_delta', text: 'Here you go.\n```json\n' },
  { type: 'text_delta', text: `${json}\n\`\`\`` },
  { type: 'usage', inputTokens: 10, outputTokens: 5, estimatedCostUsd: 0.01 },
  { type: 'usage', inputTokens: 1, outputTokens: 1, estimatedCostUsd: 0.02 },
  { type: 'done', text: `Here you go.\n\`\`\`json\n${json}\n\`\`\``, turnCount: 1 },
];

describe('createMissionThinkTurn', () => {
  it('offers no tool, passes roomAudience private, keeps memory out and names the session', async () => {
    const r = rig(answer('{"items":[]}'));
    expect(await r.turn(INPUT)).toEqual({ items: [] });
    expect(r.runs).toHaveLength(1);
    expect(r.runs[0]?.text).toBe('draft a plan');
    expect(r.runs[0]?.opts).toMatchObject({
      roomAudience: 'private',
      initiator: 'system',
      personalityId: 'engineer',
      skipMemoryPrefetch: true,
      skipProjectContext: true,
      toolsetOverride: [],
      toolsetExclude: ['read_file', 'mcp__srv__lookup'],
      sessionKey: 'mission:m1:think:plan:v0:a1',
    });
  });

  it('drains the iterator to exhaustion', async () => {
    const r = rig(answer('{}'));
    await r.turn(INPUT);
    expect(r.state.drained).toBe(true);
  });

  it('holds $0.50 first and settles at the summed usage cost', async () => {
    const r = rig(answer('{}'));
    await r.turn(INPUT);
    expect(THINK_HOLD_USD).toBe(0.5);
    expect(r.calls[0]).toBe('reserve:think-m1-plan-v0-1:0.5');
    expect(r.calls[1]).toMatch(/^settle:think-m1-plan-v0-1:0\.03/);
    expect(r.calls).toHaveLength(2);
  });

  it('numbers a second turn of the same kind and version from the holds already written', async () => {
    const r = rig(answer('{}'), { reserved: ['think-m1-plan-v0-1'] });
    await r.turn(INPUT);
    expect(r.calls[0]).toBe('reserve:think-m1-plan-v0-2:0.5');
    expect(r.runs[0]?.opts.sessionKey).toBe('mission:m1:think:plan:v0:a2');
  });

  it('a refused hold makes no model call', async () => {
    const r = rig(answer('{}'), { refuse: 'day_cap' });
    await expect(r.turn(INPUT)).rejects.toThrow('think_budget_day_cap');
    expect(r.runs).toEqual([]);
    expect(r.calls).toEqual(['reserve:think-m1-plan-v0-1:0.5']);
  });

  it('garbage is unknown, not a throw: no code block, bad JSON', async () => {
    for (const text of ['no block here', '```json\n{nope\n```', '```ts\nconst a = 1;\n```']) {
      const r = rig([
        { type: 'text_delta', text },
        { type: 'done', text, turnCount: 1 },
      ]);
      expect(await r.turn(INPUT)).toBeUndefined();
    }
  });

  it('a tool call fails the turn closed, after the drain and the settle', async () => {
    const r = rig([
      { type: 'tool_start', toolCallId: 't1', toolName: 'read_file', args: {} },
      ...answer('{}'),
    ]);
    await expect(r.turn(INPUT)).rejects.toThrow('think_tool_called');
    expect(r.state.drained).toBe(true);
    expect(r.calls.some((c) => c.startsWith('settle:'))).toBe(true);
  });

  it('a loop that throws before any cost releases the hold', async () => {
    const r = rig(answer('{}'), { throwAt: 1 });
    await expect(r.turn(INPUT)).rejects.toThrow('loop blew up');
    expect(r.calls).toEqual(['reserve:think-m1-plan-v0-1:0.5', 'release:think-m1-plan-v0-1']);
  });

  it('a loop that throws after it cost money settles that cost, not a release (M1)', async () => {
    // Events: text, text, usage 0.01, usage 0.02, done; the loop throws at index 3, after 0.01 was spent.
    const r = rig(answer('{}'), { throwAt: 3 });
    await expect(r.turn(INPUT)).rejects.toThrow('loop blew up');
    expect(r.calls).toEqual(['reserve:think-m1-plan-v0-1:0.5', 'settle:think-m1-plan-v0-1:0.01']);
  });

  it('a lost or closed tick reserves no hold and makes no model call (L1)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'think-closed-'));
    try {
      const first = await tryAcquireMissionWriteLock(dir, 0);
      if (!first.ok) throw new Error('setup');
      const held = createMissionTickLock({ dataDir: dir, release: first.release });
      const r = rig(answer('{}'));
      held.release();
      await expect(held.run(() => r.turn(INPUT))).rejects.toThrow('missions_lock_lost');
      expect(r.calls).toEqual([]);
      expect(r.runs).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('the model call runs with the tick lock given back; the hold and the settle run under it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'think-lock-'));
    try {
      const first = await tryAcquireMissionWriteLock(dir, 0);
      if (!first.ok) throw new Error('setup');
      const held = createMissionTickLock({ dataDir: dir, release: first.release });
      const seen: string[] = [];
      let open: () => void = () => {};
      const slow = new Promise<void>((r) => {
        open = r;
      });
      const turn = createMissionThinkTurn({
        loop: {
          run: () =>
            (async function* () {
              const owner = await tryAcquireMissionWriteLock(dir, 0);
              seen.push(`owner:${owner.ok}`);
              if (owner.ok) owner.release();
              await slow;
              yield { type: 'done', text: '```json\n{}\n```', turnCount: 1 } as AgentEvent;
            })(),
        },
        registeredTools: () => [],
        budget: {
          reserve: async () => {
            seen.push(`reserve:${(await tryAcquireMissionWriteLock(dir, 0)).ok ? 'free' : 'held'}`);
            return { ok: true, reservation: {} } as never;
          },
          settle: () => {
            seen.push('settle');
            return null;
          },
          release: () => null,
        },
        store: { listReservations: () => [] },
      });
      const running = held.run(() => turn(INPUT));
      await new Promise((r) => setTimeout(r, 20));
      open();
      expect(await running).toEqual({});
      // The reserve ran with the lock held (the probe was refused), the owner got it mid-call.
      expect(seen).toEqual(['reserve:held', 'owner:true', 'settle']);
      held.release();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('firstJsonBlock', () => {
  it('takes the first fenced block only', () => {
    expect(firstJsonBlock('a\n```json\n{"a":1}\n```\nb\n```json\n{"a":2}\n```')).toEqual({ a: 1 });
    expect(firstJsonBlock('```\n[1,2]\n```')).toEqual([1, 2]);
  });

  it('reads a block fenced with another language tag (seen live: typescript)', () => {
    expect(firstJsonBlock('Plan:\n```typescript\n{"items":[1]}\n```')).toEqual({ items: [1] });
  });

  it('reads an untagged fence', () => {
    expect(firstJsonBlock('```\n{"a":1}\n```')).toEqual({ a: 1 });
  });

  it('reads bare JSON when no fenced block parses', () => {
    expect(firstJsonBlock('  {"items":[]}\n')).toEqual({ items: [] });
  });

  it('skips a first block that is not JSON and takes the next that parses', () => {
    expect(firstJsonBlock('```bash\nls -la\n```\n```json\n{"a":2}\n```')).toEqual({ a: 2 });
  });

  it('is undefined for garbage', () => {
    expect(firstJsonBlock('no json here')).toBeUndefined();
    expect(firstJsonBlock('```ts\nconst a = 1;\n```')).toBeUndefined();
  });
});
