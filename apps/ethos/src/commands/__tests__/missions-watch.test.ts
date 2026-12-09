// `ethos missions watch <id> [--once]` and the item rows `show` gains (plan B3). `--once` and `show`
// run on the real standalone runtime (missions-cli-fixtures.ts); the polling loop runs on a scripted
// `liveOf` so it can be driven poll by poll.

import type { MissionLive } from '@ethosagent/wiring';
import { describe, expect, it } from 'vitest';
import { itemRowLine, runWatchVerb } from '../missions-watch';
import { errorOf, run, seed } from './missions-cli-fixtures';

const live = (digest: string, over: Partial<MissionLive> = {}): MissionLive => ({
  missionId: 'm1',
  state: 'active',
  now: { sentence: `now ${digest}`, tone: 'neutral' },
  items: [
    {
      n: 1,
      id: 'plan-a',
      title: 'Auth API',
      versionId: 'v1',
      state: 'in_goal',
      role: 'work',
      goalId: 'g1',
      phase: 'running',
      label: 'Running',
      attempt: 2,
    },
  ],
  feed: [],
  digest,
  ...over,
});

const row = (id: string, sentence: string) => ({
  id,
  at: '2026-12-09T00:00:00.000Z',
  category: 'work' as const,
  tone: 'neutral' as const,
  sentence,
});

describe('ethos missions watch', () => {
  it('--once prints the now line and the work of a real mission; an unknown id is NOT_FOUND', async () => {
    await seed();
    const out = await run('watch', 'habit-coach', '--once');
    expect(out.lines[0]).toBe('Now: The mission is a draft; nothing runs until it is activated.');
    expect(out.lines).toContain('Work: none adopted yet.');
    expect((await errorOf(run('watch', 'nope', '--once'))).code).toBe('NOT_FOUND');
  });

  it('show lists the work rows too', async () => {
    await seed();
    const out = await run('show', 'habit-coach');
    expect(out.lines).toContain('Work: none adopted yet.');
    expect(out.data.work).toEqual([]);
  });

  it('reprints only when the digest changes and appends only new feed rows', async () => {
    const script = [
      live('a', { feed: [row('f1', 'Item 1 started.')] }),
      live('a', { feed: [row('f1', 'Item 1 started.')] }),
      live('b', { feed: [row('f1', 'Item 1 started.'), row('f2', 'Done: git_push main.')] }),
    ];
    let polls = 0;
    const stop = new AbortController();
    const printed: string[] = [];
    await runWatchVerb('m1', [], {
      missions: {
        liveOf: async () => {
          const next = script[Math.min(polls, script.length - 1)] ?? null;
          polls += 1;
          if (polls >= script.length) stop.abort();
          return next;
        },
      },
      print: (l) => printed.push(l),
      signal: stop.signal,
      sleep: async () => undefined,
    });
    expect(printed.filter((l) => l.startsWith('Now:'))).toEqual(['Now: now a', 'Now: now b']);
    expect(printed.filter((l) => l.includes('Item 1 started.'))).toHaveLength(1);
    expect(printed).toContain('+ 2026-12-09T00:00:00.000Z  Done: git_push main.');
    expect(printed).toContain('  1. Auth API  ⏳ Running · attempt 2');
    expect(printed).toContain('     goal g1 (web: /goals/g1)');
  });

  it('labels the verify and fix items and shouts an Ethos bug', () => {
    const base = live('a').items[0];
    if (base === undefined) throw new Error('fixture');
    expect(itemRowLine({ ...base, role: 'verify', title: 'Verify v1 on main' })).toBe(
      '1. Verification: Verify v1 on main  ⏳ Running · attempt 2',
    );
    const { attempt: _attempt, ...noAttempt } = base;
    expect(
      itemRowLine({
        ...noAttempt,
        role: 'fix',
        phase: 'blocked',
        label: 'Blocked',
        ethosBug: true,
        reason: 'suspected Ethos bug: stream error',
      }),
    ).toBe(
      '1. Fix: Auth API  ✗ Blocked (suspected Ethos bug: stream error)  SUSPECTED ETHOS BUG: parked, not retried',
    );
  });
});
