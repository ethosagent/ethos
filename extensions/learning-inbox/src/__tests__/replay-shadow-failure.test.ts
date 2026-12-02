// A candidate whose shadow cannot be built (a stale or corrupt lesson, an Expression with no
// SOUL.md) is an INCOMPLETE replay that is recorded, not a throw out of `replayCandidate`: the
// candidate leaves `pending_replay` and is not retried (and not re-failed) every night.

import { InMemorySessionStore } from '@ethosagent/core';
import { InMemoryStorage } from '@ethosagent/storage-fs';
import type { LLMProvider } from '@ethosagent/types';
import { beforeEach, describe, expect, it } from 'vitest';
import { replayCandidate } from '../replay';
import {
  listCandidates,
  listReplayRunIds,
  readCandidate,
  readReplayRun,
  submitCandidate,
} from '../store';

const DATA = '/ethos';
const PID = 'scout';

let storage: InMemoryStorage;

beforeEach(() => {
  storage = new InMemoryStorage();
});

function deps(shadowFor: (c: { id: string }) => Promise<{ path: string; content: string }>) {
  return {
    storage,
    dataDir: DATA,
    createArm: async () => {
      throw new Error('no case should run');
    },
    newSession: () => new InMemorySessionStore(),
    grader: {} as LLMProvider,
    runOptions: { dryRun: true, temperature: 0 } as const,
    settings: { maxCases: 8, maxCostUsd: 0.5 },
    shadowFor,
  };
}

function submit(content: string) {
  return submitCandidate(storage, DATA, {
    kind: 'skill',
    op: 'create',
    personalityId: PID,
    origin: 'fork',
    destination: '/ethos/skills/x.md',
    content,
  });
}

describe('replayCandidate when the shadow cannot be built', () => {
  it('records an incomplete scorecard with the error and leaves pending_replay', async () => {
    const bad = await submit('bad');
    const { candidate, report } = await replayCandidate(
      deps(async () => {
        throw new Error('lesson delta is stale against the live playbook: gone');
      }),
      bad.id,
    );

    expect(report).toMatchObject({
      verdict: 'incomplete',
      stopReason: 'error',
      error: 'lesson delta is stale against the live playbook: gone',
      cases: [],
      testedOn: PID,
    });
    expect(candidate.status).toBe('pending_review');
    expect(candidate.verdict).toBe('incomplete');
    expect(await readReplayRun(storage, DATA, bad.id, report.runId)).toMatchObject({
      verdict: 'incomplete',
      error: report.error,
    });
    // Not retried: nothing is waiting for replay any more.
    expect(await listCandidates(storage, DATA, { status: 'pending_replay' })).toEqual([]);
    expect((await readCandidate(storage, DATA, bad.id))?.status).toBe('pending_review');
  });

  it('a corrupt-playbook failure is recorded the same way', async () => {
    const bad = await submit('corrupt');
    const { report } = await replayCandidate(
      deps(async () => {
        throw new Error('Playbook is corrupt: not a JSON object');
      }),
      bad.id,
    );
    expect(report.error).toMatch(/Playbook is corrupt/);
    expect(report.verdict).toBe('incomplete');
  });

  it('another candidate in the same loop still replays', async () => {
    const bad = await submit('bad');
    const good = await submit('good');
    const d = deps(async (c) => {
      if (c.id === bad.id) throw new Error('stale');
      return { path: '/ethos/skills/x.md', content: 'ok' };
    });
    const ids = (await listCandidates(storage, DATA, { status: 'pending_replay' })).map(
      (c) => c.id,
    );
    expect(ids).toHaveLength(2);
    const reports = [];
    for (const id of ids) reports.push((await replayCandidate(d, id)).report);

    expect(reports.find((r) => r.candidateId === bad.id)?.stopReason).toBe('error');
    expect(reports.find((r) => r.candidateId === good.id)?.stopReason).not.toBe('error');
    expect(await listCandidates(storage, DATA, { status: 'pending_replay' })).toEqual([]);
  });

  it('still rejects a non-dry-run replay: the safety guard is not swallowed', async () => {
    const c = await submit('x');
    await expect(
      replayCandidate(
        {
          ...deps(async () => ({ path: '/ethos/skills/x.md', content: 'ok' })),
          runOptions: { dryRun: false, temperature: 0 } as never,
        },
        c.id,
      ),
    ).rejects.toThrow(/dryRun/);
    expect((await readCandidate(storage, DATA, c.id))?.status).toBe('pending_replay');
    expect(await listReplayRunIds(storage, DATA, c.id)).toEqual([]);
  });
});
