// `ethos missions` show/export reports and the `idea` verb, against a read view that also holds rows
// the CLI cannot create. Split out of missions-cli.test.ts; setup in missions-cli-fixtures.ts.

import { describe, expect, it } from 'vitest';
import { runMissionsCommand } from '../missions';
import { dataDir, env, errorOf, run, seed, standalone, storage } from './missions-cli-fixtures';

// A runtime whose read view also holds rows the CLI cannot create (ideas, reports): the real
// view for everything else, `decideIdea` recorded.
function withRows(rows: { reports?: unknown[]; decideThrows?: Error }) {
  const decided: unknown[][] = [];
  const missions: Parameters<typeof runMissionsCommand>[1]['missions'] = {
    open: async () => {
      const { view } = await standalone.missions.open();
      return {
        view: {
          ...view,
          listReports: () => (rows.reports ?? []) as ReturnType<typeof view.listReports>,
        },
      };
    },
    transition: standalone.missions.transition,
    openQuestions: standalone.missions.openQuestions,
    recentFyis: standalone.missions.recentFyis,
    answerQuestion: standalone.missions.answerQuestion,
    save: standalone.missions.save,
    undoAction: standalone.missions.undoAction,
    redoAction: standalone.missions.redoAction,
    resumeClass: standalone.missions.resumeClass,
    enqueueWake: standalone.missions.enqueueWake,
    decideIdea: async (...a) => {
      decided.push(a);
      if (rows.decideThrows) throw rows.decideThrows;
      return { id: a[1], state: a[2] === 'reject' ? 'rejected' : 'adopted' } as never;
    },
  };
  const go = (args: string[], shellEnv?: Record<string, string>) =>
    runMissionsCommand(args, {
      missions,
      storage,
      dataDir,
      env,
      ...(shellEnv ? { shellEnv } : {}),
    });
  return { go, decided };
}

describe('ethos missions reports in show and export', () => {
  const REPORTS = [
    {
      id: 'r1',
      missionId: 'habit-coach',
      kind: 'daily',
      state: 'sent',
      bodyMd: 'Old news.',
      sentAt: null,
      createdAt: '2026-12-01T08:00:00.000Z',
      deliveryRef: 'telegram:1',
    },
    {
      id: 'r2',
      missionId: 'habit-coach',
      kind: 'fyi',
      state: 'owed',
      bodyMd: 'Newest words.',
      sentAt: null,
      createdAt: '2026-12-02T08:00:00.000Z',
      deliveryRef: null,
    },
    {
      id: 'r3',
      missionId: 'habit-coach',
      kind: 'daily',
      state: 'skipped_empty',
      bodyMd: null,
      sentAt: null,
      createdAt: '2026-12-03T08:00:00.000Z',
      deliveryRef: null,
    },
  ];

  it('show prints the newest report body (any channel) under the status sentence', async () => {
    await seed();
    const { go } = withRows({ reports: REPORTS });
    const out = await go(['show', 'habit-coach']);
    const at = out.lines.findIndex((l) => l.startsWith('Status:'));
    expect(out.lines[at + 1]).toBe('Next: Start');
    expect(out.lines.slice(at + 2, at + 4)).toEqual([
      'Latest report (fyi, 2026-12-02T08:00:00.000Z):',
      'Newest words.',
    ]);
  });

  it('show prints no report block when there is none, and export includes reports', async () => {
    await seed();
    expect((await run('show', 'habit-coach')).lines.join('\n')).not.toContain('Latest report');
    const { go } = withRows({ reports: REPORTS });
    const out = await go(['export', 'habit-coach']);
    expect((out.data.reports as unknown[]).length).toBe(3);
  });
});

describe('ethos missions idea', () => {
  it('adopt and reject call decideIdea as cli and print the new state', async () => {
    await seed();
    const { go, decided } = withRows({});
    const adopted = await go(['idea', 'habit-coach', 'i1', 'adopt', '--reason', 'good one']);
    expect(adopted.lines).toEqual(['habit-coach: idea i1 adopted']);
    expect(adopted.data).toEqual({ item: { id: 'i1', state: 'adopted' } });
    await go(['idea', 'habit-coach', 'i2', 'reject']);
    expect(decided).toEqual([
      ['habit-coach', 'i1', 'adopt', 'cli', 'good one'],
      ['habit-coach', 'i2', 'reject', 'cli', undefined],
    ]);
  });

  it('idea adopt and reject from an agent shell are both refused', async () => {
    await seed();
    const { go, decided } = withRows({});
    const err = await errorOf(
      go(['idea', 'habit-coach', 'i1', 'adopt'], { ETHOS_AGENT_SHELL: '1' }),
    );
    expect(err.code).toBe('FORBIDDEN');
    expect(err.cause).toContain('owner_terminal_required');
    expect(decided).toEqual([]);
    const rejected = await errorOf(
      go(['idea', 'habit-coach', 'i1', 'reject'], { ETHOS_AGENT_SHELL: '1' }),
    );
    expect(rejected.code).toBe('FORBIDDEN');
    expect(rejected.cause).toContain('owner_terminal_required');
    expect(rejected.cause).toContain('rejecting an idea');
    expect(decided).toEqual([]);
    await go(['idea', 'habit-coach', 'i1', 'reject']);
    expect(decided).toHaveLength(1);
  });

  it('retry calls decideIdea as cli for a failed item and prints it adopted again', async () => {
    await seed();
    const { go, decided } = withRows({});
    const out = await go(['idea', 'habit-coach', 'i1', 'retry', '--reason', 'log checked']);
    expect(out.lines).toEqual(['habit-coach: idea i1 adopted']);
    expect(decided).toEqual([['habit-coach', 'i1', 'retry', 'cli', 'log checked']]);
  });

  it('retry from an agent shell is refused and writes nothing', async () => {
    await seed();
    const { go, decided } = withRows({});
    const err = await errorOf(
      go(['idea', 'habit-coach', 'i1', 'retry'], { ETHOS_AGENT_SHELL: '1' }),
    );
    expect(err.code).toBe('FORBIDDEN');
    expect(err.cause).toContain('retrying an idea');
    expect(decided).toEqual([]);
  });

  it('a retry of an item that is not failed is refused as invalid input', async () => {
    await seed();
    const illegal = withRows({
      decideThrows: new Error('illegal_transition: item i1 is adopted, not failed'),
    });
    const e = await errorOf(illegal.go(['idea', 'habit-coach', 'i1', 'retry']));
    expect(e.code).toBe('INVALID_INPUT');
    expect(e.cause).toContain('not failed');
  });

  it('refuses bad input, an unknown mission and an unknown item', async () => {
    await seed();
    const { go } = withRows({ decideThrows: new Error('backlog_item_not_found: nope') });
    expect((await errorOf(go(['idea', 'habit-coach']))).code).toBe('INVALID_INPUT');
    expect((await errorOf(go(['idea', 'habit-coach', 'i1', 'maybe']))).code).toBe('INVALID_INPUT');
    expect((await errorOf(go(['idea', 'ghost', 'i1', 'adopt']))).code).toBe('NOT_FOUND');
    expect((await errorOf(go(['idea', 'habit-coach', 'nope', 'adopt']))).code).toBe('NOT_FOUND');
    const illegal = withRows({
      decideThrows: new Error('illegal_transition: item i1 is adopted, not proposed'),
    });
    const e = await errorOf(illegal.go(['idea', 'habit-coach', 'i1', 'adopt']));
    expect(e.code).toBe('INVALID_INPUT');
    expect(e.cause).toContain('illegal_transition');
  });
});
