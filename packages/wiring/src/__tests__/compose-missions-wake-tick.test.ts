// Task 4.7c: the mission tick is what drains the wake queue in production. A wake an event source
// queued (`enqueueWake`) becomes one woken turn at the next tick, after the write lock is released;
// with no turn port wired the wake stays pending; the second tick finds nothing left.
import type { MissionPosturePorts } from '@ethosagent/mission-runner';
import { describe, expect, it, vi } from 'vitest';
import { MAX_CONCURRENT_WAKE_TURNS, type WakeTurnInput } from '../compose-missions-wake-drain';
import { build, ENABLED, setConstitution } from './compose-missions-fixtures';

const endsOn = new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10);
const charter = (level: 0 | 1): string =>
  [
    'id: m1',
    'title: Mission m1',
    'personality: engineer',
    'outcome: Ship the thing people use',
    `level: ${level}`,
    'mode: standard',
    'versions:',
    '  - id: v0',
    '    done_when: it works',
    'triggers:',
    '  - git: [ci_failed]',
    'grant: { spend: { usd_per_day: 10 } }',
    'workspace: { provider: e2b }',
    `stop: { ends_on: ${endsOn} }`,
    '',
  ].join('\n');

const posture: MissionPosturePorts = {
  defaultSandboxProvider: async () => undefined,
  toolsInSandbox: async () => true,
};

async function active(
  level: 0 | 1,
  wakeTurn?: ReturnType<typeof turnPort>['port'],
  ceiling = true,
) {
  setConstitution(ceiling ? `${ENABLED}  maxUsdPerDay: 100\n` : ENABLED);
  const rt = build({ posture, ...(wakeTurn ? { wakeTurn } : {}) });
  const res = await rt.save({ yaml: charter(level), actor: { id: 'cli' } });
  if (!res.ok) throw new Error(`save failed: ${res.code} ${res.message}`);
  await rt.transition('m1', { state: 'active', expectedCharterSha256: res.charterSha256 }, 'cli');
  return rt;
}

function turnPort() {
  const turns: WakeTurnInput[] = [];
  const tails: string[] = [];
  const port = {
    runTurn: (input: WakeTurnInput) => {
      turns.push(input);
      return (async function* () {
        yield { type: 'done' };
        tails.push(input.sessionKey);
      })();
    },
  };
  return { port, turns, tails };
}

/** A turn port whose turns wait on `open()` (or end when aborted, with `endsOnAbort`). */
function gatedPort(opts: { endsOnAbort?: boolean } = {}) {
  const turns: WakeTurnInput[] = [];
  const tails: string[] = [];
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const port = {
    runTurn: (input: WakeTurnInput) => {
      turns.push(input);
      return (async function* () {
        await new Promise<void>((resolve) => {
          void gate.then(resolve);
          if (opts.endsOnAbort) input.abortSignal.addEventListener('abort', () => resolve());
        });
        yield { type: 'done' };
        tails.push(input.sessionKey);
      })();
    },
  };
  return { port, turns, tails, open: () => release() };
}

const wake = {
  missionId: 'm1',
  source: 'event' as const,
  reason: 'git ci_failed',
  trigger: { kind: 'git', event: 'ci_failed' } as const,
  eventRef: 'git:ci_failed:abc',
};

describe('the mission tick drains the wake queue', () => {
  it('runs one woken turn for a queued event wake, drained, and not again', async () => {
    const t = turnPort();
    const rt = await active(1, t.port);
    expect(await rt.enqueueWake(wake, 'system')).toMatchObject({ ok: true });
    await rt.tick();
    await vi.waitFor(() => expect(t.tails).toHaveLength(1));
    expect(t.turns).toHaveLength(1);
    expect(t.turns[0]).toMatchObject({ roomAudience: 'private', personalityId: 'engineer' });
    expect(t.turns[0]?.sessionKey).toMatch(/^mission:m1:wake:/);
    expect((await rt.recentWakes('m1')).map((w) => w.state)).toEqual(['fired']);
    await rt.tick();
    expect(t.turns).toHaveLength(1);
  });

  it('tick resolves without waiting for a slow woken turn', async () => {
    const g = gatedPort();
    const rt = await active(1, g.port);
    await rt.enqueueWake(wake, 'system');
    const first = await Promise.race([
      rt.tick().then(() => 'ticked'),
      new Promise<string>((resolve) => setTimeout(() => resolve('blocked'), 400)),
    ]);
    expect(first).toBe('ticked');
    expect(g.turns).toHaveLength(1);
    expect(g.tails).toHaveLength(0);
    g.open();
    await vi.waitFor(() => expect(g.tails).toHaveLength(1));
  });

  it('dispose aborts an in-flight woken turn and waits for it to end', async () => {
    const g = gatedPort({ endsOnAbort: true });
    const rt = await active(1, g.port);
    await rt.enqueueWake(wake, 'system');
    await Promise.race([rt.tick(), new Promise((resolve) => setTimeout(resolve, 400))]);
    expect(g.turns).toHaveLength(1);
    expect(g.tails).toHaveLength(0);
    await rt.dispose();
    expect(g.tails).toHaveLength(1);
  });

  it('runs one woken turn per mission at a time, across ticks (cap: MAX_CONCURRENT_WAKE_TURNS)', async () => {
    expect(MAX_CONCURRENT_WAKE_TURNS).toBe(2);
    const g = gatedPort();
    const rt = await active(1, g.port);
    for (const ref of ['a', 'b', 'c']) {
      await rt.enqueueWake({ ...wake, eventRef: `git:ci_failed:${ref}` }, 'system');
    }
    for (let i = 0; i < 4; i++) {
      await Promise.race([rt.tick(), new Promise((resolve) => setTimeout(resolve, 400))]);
    }
    // One mission holds one slot: its other two wakes wait (compose-missions-many.test.ts).
    expect(g.turns).toHaveLength(1);
    g.open();
    await vi.waitFor(() => expect(g.tails).toHaveLength(1));
    await rt.tick();
    await vi.waitFor(() => expect(g.turns).toHaveLength(2));
    g.open();
  });

  it('refuses the wake of a level 0 mission instead of running it', async () => {
    const t = turnPort();
    const rt = await active(0, t.port);
    await rt.enqueueWake(wake, 'system');
    await rt.tick();
    expect(t.turns).toEqual([]);
    expect((await rt.recentWakes('m1'))[0]).toMatchObject({
      state: 'refused',
      refusal: 'level_below_1',
    });
  });

  it('goes through the budget: with no daily ceiling the claim is refused and no turn runs', async () => {
    const t = turnPort();
    const rt = await active(1, t.port, false);
    await rt.enqueueWake(wake, 'system');
    await rt.tick();
    expect(t.turns).toEqual([]);
    expect((await rt.recentWakes('m1'))[0]).toMatchObject({
      state: 'refused',
      refusal: 'no_global_ceiling',
    });
  });

  it('with no turn port wired the wake stays pending', async () => {
    const rt = await active(1);
    await rt.enqueueWake(wake, 'system');
    await rt.tick();
    expect((await rt.recentWakes('m1')).map((w) => w.state)).toEqual(['pending']);
  });
});
