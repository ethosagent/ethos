import { EthosError } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import {
  type DesktopCommandDeps,
  type DesktopOps,
  type RecordedSession,
  type RecordedStep,
  runDesktop,
} from '../desktop';

// plan 08 Task 5.3: `ethos desktop ls | stop | prune | replay`, driven with fakes for the
// recordings (sessions.db) and the docker host. The real stores are wired in `openRealOps`.

const NOW = Date.UTC(2026, 10, 28, 12, 0, 0);

function step(over: Partial<RecordedStep> = {}): RecordedStep {
  return {
    runSeq: 1,
    step: 1,
    ts: Date.UTC(2026, 10, 28, 11, 0, 5),
    actor: 'agent',
    tool: 'desktop_click',
    effect: 'edit',
    approval: 'none',
    framePath: 'desktop/recordings/abc/1/1.png',
    ...over,
  };
}

function rig(
  over: {
    sessions?: RecordedSession[];
    steps?: RecordedStep[];
    containers?: string[];
    pruned?: number;
  } = {},
) {
  const log: string[] = [];
  const calls: string[] = [];
  let closed = 0;
  const ops: DesktopOps = {
    sessions: async () => over.sessions ?? [],
    steps: async (sessionId, runSeq) => {
      calls.push(`steps:${sessionId}:${runSeq ?? '*'}`);
      return (over.steps ?? []).filter((s) => runSeq === undefined || s.runSeq === runSeq);
    },
    prune: async (cutoff) => {
      calls.push(`prune:${cutoff}`);
      return over.pruned ?? 0;
    },
    containers: async () => over.containers ?? [],
    removeContainer: async (name) => {
      calls.push(`remove:${name}`);
    },
    containerName: (id) => `ethos-desktop-${id}`,
    framePath: (rel) => `/data/${rel}`,
    now: () => NOW,
    close: () => {
      closed++;
    },
  };
  const deps: DesktopCommandDeps = {
    contextDir: '/unused',
    run: async () => ({ code: 0, stdout: '', stderr: '' }),
    log: (l) => log.push(l),
    openOps: async () => ops,
  };
  return { deps, log, calls, closed: () => closed };
}

describe('ethos desktop ls', () => {
  it('lists recorded sessions with their state, newest first, and flags a container nothing recorded', async () => {
    const { deps, log } = rig({
      sessions: [
        { sessionId: 'sess_b', runs: 2, steps: 31, lastTs: NOW - 5 * 60_000 },
        { sessionId: 'sess_a', runs: 1, steps: 4, lastTs: NOW - 3 * 86_400_000 },
      ],
      containers: ['ethos-desktop-sess_b', 'ethos-desktop-orphan'],
    });
    await runDesktop(['ls'], deps);
    expect(log).toEqual([
      'session                           state    runs  steps  last activity',
      'sess_b                            running  2     31     5m ago',
      'sess_a                            stopped  1     4      3d ago',
      '(container ethos-desktop-orphan)  running  -     -      -',
    ]);
  });

  it('says so when there is nothing', async () => {
    const { deps, log } = rig();
    await runDesktop(['ls'], deps);
    expect(log).toEqual(['No desktop sessions recorded and no desktop containers running.']);
  });

  it('rejects stray arguments and always closes the stores', async () => {
    const r = rig();
    await expect(runDesktop(['ls', 'x'], r.deps)).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    expect(r.closed()).toBe(1);
  });
});

describe('ethos desktop stop', () => {
  it('removes the running container of the session', async () => {
    const { deps, calls, log } = rig({ containers: ['ethos-desktop-sess_a'] });
    await runDesktop(['stop', 'sess_a'], deps);
    expect(calls).toEqual(['remove:ethos-desktop-sess_a']);
    expect(log.join('\n')).toContain('Stopped the desktop of session sess_a');
  });

  it('is NOT_FOUND for a session with no running desktop, and removes nothing', async () => {
    const { deps, calls } = rig({ containers: ['ethos-desktop-other'] });
    const err = await runDesktop(['stop', 'sess_a'], deps).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(EthosError);
    expect(err).toMatchObject({ code: 'NOT_FOUND' });
    expect(calls).toEqual([]);
  });

  it('needs exactly one session', async () => {
    const { deps } = rig();
    await expect(runDesktop(['stop'], deps)).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(runDesktop(['stop', 'a', 'b'], deps)).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    });
  });
});

describe('ethos desktop prune', () => {
  it('defaults to 14 days', async () => {
    const { deps, calls, log } = rig({ pruned: 3 });
    await runDesktop(['prune'], deps);
    expect(calls).toEqual([`prune:${NOW - 14 * 86_400_000}`]);
    expect(log).toEqual(['Pruned desktop recordings older than 14d (3 frames).']);
  });

  it('takes --older-than in days or hours', async () => {
    const days = rig({ pruned: 1 });
    await runDesktop(['prune', '--older-than', '2d'], days.deps);
    expect(days.calls).toEqual([`prune:${NOW - 2 * 86_400_000}`]);
    expect(days.log).toEqual(['Pruned desktop recordings older than 2d (1 frame).']);
    const hours = rig();
    await runDesktop(['prune', '--older-than', '36h'], hours.deps);
    expect(hours.calls).toEqual([`prune:${NOW - 36 * 3_600_000}`]);
  });

  it('rejects a malformed age and unknown flags before touching anything', async () => {
    for (const argv of [
      ['prune', '--older-than', 'soon'],
      ['prune', '--older-than'],
      ['prune', '--older-than', '0d'],
      ['prune', '--bogus'],
    ]) {
      const r = rig();
      await expect(runDesktop(argv, r.deps)).rejects.toMatchObject({ code: 'INVALID_INPUT' });
      expect(r.calls).toEqual([]);
    }
  });
});

describe('ethos desktop replay', () => {
  const steps = [
    step({ runSeq: 1, step: 1 }),
    step({
      runSeq: 1,
      step: 2,
      actor: 'human',
      tool: 'desktop_takeover',
      effect: 'none',
      framePath: null,
    }),
    step({ runSeq: 2, step: 1, effect: 'send', approval: 'granted' }),
  ];

  it('prints a dense table per run with frame paths', async () => {
    const { deps, log, calls } = rig({ steps });
    await runDesktop(['replay', 'sess_a'], deps);
    expect(calls).toEqual(['steps:sess_a:*']);
    expect(log).toEqual([
      'run 1',
      'step  time (UTC)           actor  tool              effect  approval  frame',
      '1     2026-11-28 11:00:05  agent  desktop_click     edit    none      /data/desktop/recordings/abc/1/1.png',
      '2     2026-11-28 11:00:05  human  desktop_takeover  none    none      -',
      '',
      'run 2',
      'step  time (UTC)           actor  tool           effect  approval  frame',
      '1     2026-11-28 11:00:05  agent  desktop_click  send    granted   /data/desktop/recordings/abc/1/1.png',
    ]);
  });

  it('--run limits it to one run', async () => {
    const { deps, log, calls } = rig({ steps });
    await runDesktop(['replay', 'sess_a', '--run', '2'], deps);
    expect(calls).toEqual(['steps:sess_a:2']);
    expect(log[0]).toBe('run 2');
    expect(log).toHaveLength(3);
  });

  it('is NOT_FOUND for a session or run with no steps', async () => {
    const { deps } = rig({ steps });
    await expect(runDesktop(['replay', 'nope'], rig().deps)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    await expect(runDesktop(['replay', 'sess_a', '--run', '9'], deps)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  });

  it('rejects a missing session, a bad --run and extra arguments', async () => {
    for (const argv of [
      ['replay'],
      ['replay', 'a', '--run', 'x'],
      ['replay', 'a', '--run', '0'],
      ['replay', 'a', 'b'],
      ['replay', '--bogus'],
    ]) {
      await expect(runDesktop(argv, rig({ steps }).deps)).rejects.toMatchObject({
        code: 'INVALID_INPUT',
      });
    }
  });
});

describe('ethos desktop usage', () => {
  it('lists the new subcommands in the usage text', async () => {
    const err = await runDesktop(['frobnicate'], rig().deps).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(EthosError);
    const action = err instanceof EthosError ? err.action : '';
    for (const sub of ['build-image', 'ls', 'stop <session>', 'prune', 'replay <session>']) {
      expect(action).toContain(sub);
    }
  });
});

describe('ethos desktop --json', () => {
  it('ls prints one document with the sessions and the unrecorded containers', async () => {
    const { deps, log } = rig({
      sessions: [{ sessionId: 'sess_b', runs: 2, steps: 31, lastTs: NOW - 60_000 }],
      containers: ['ethos-desktop-sess_b', 'ethos-desktop-orphan'],
    });
    await runDesktop(['ls', '--json'], deps);
    expect(log).toHaveLength(1);
    expect(JSON.parse(log[0] ?? '')).toEqual({
      ok: true,
      sessions: [
        {
          sessionId: 'sess_b',
          state: 'running',
          runs: 2,
          steps: 31,
          lastActivity: '2026-11-28T11:59:00.000Z',
        },
      ],
      unrecordedContainers: ['ethos-desktop-orphan'],
    });
  });

  it('replay, prune and stop print one document each, flag in any position', async () => {
    const replay = rig({ steps: [step()] });
    await runDesktop(['replay', '--json', 'sess_a'], replay.deps);
    expect(JSON.parse(replay.log[0] ?? '')).toEqual({
      ok: true,
      session: 'sess_a',
      steps: [
        {
          runSeq: 1,
          step: 1,
          ts: '2026-11-28T11:00:05.000Z',
          actor: 'agent',
          tool: 'desktop_click',
          effect: 'edit',
          approval: 'none',
          frame: '/data/desktop/recordings/abc/1/1.png',
        },
      ],
    });
    const prune = rig({ pruned: 2 });
    await runDesktop(['prune', '--older-than', '7d', '--json'], prune.deps);
    expect(JSON.parse(prune.log[0] ?? '')).toEqual({ ok: true, olderThan: '7d', frames: 2 });
    const stop = rig({ containers: ['ethos-desktop-sess_a'] });
    await runDesktop(['stop', 'sess_a', '--json'], stop.deps);
    expect(JSON.parse(stop.log[0] ?? '')).toEqual({
      ok: true,
      stopped: 'sess_a',
      container: 'ethos-desktop-sess_a',
    });
  });
});
