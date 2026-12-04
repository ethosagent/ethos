// Experience flywheel B3: the replay shadow for a lesson candidate (R9).
//
// The shadow is the bytes the live playbook WOULD have after promotion, at the
// personality's playbook path. A corrupt live playbook or a stale delta throws,
// the same way an Expression candidate with no SOUL.md does: `replayCandidate`
// lets it propagate rather than measuring against a wrong baseline.

import { InMemorySessionStore } from '@ethosagent/core';
import {
  emptyPlaybook,
  lessonIdFor,
  OverlayStorage,
  PlaybookCorruptError,
  type PlaybookEntry,
  type PromoteDeps,
  playbookPath,
  playbooksDir,
  promote,
  readCandidate,
  readReplayRun,
  replayCandidate,
  serializePlaybook,
  submitCandidate,
} from '@ethosagent/learning-inbox';
import { InMemoryStorage } from '@ethosagent/storage-fs';
import { BoundaryError, type LLMProvider } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { shadowForCandidate } from '../learning-replay';

const DATA = '/ethos';
const PID = 'scout';
const PATH = playbookPath(DATA, PID);

function entry(text: string, at: string): PlaybookEntry {
  const scope = { kind: 'personality' } as const;
  return {
    id: lessonIdFor(text, scope),
    text,
    scope,
    sourceSessionIds: ['s1'],
    sourceCandidateId: null,
    createdAt: at,
  };
}

const LIVE = entry('Check the file exists first.', '2026-01-01T00:00:00.000Z');
const NEW = entry('Quote paths with spaces.', '2026-02-01T00:00:00.000Z');

async function liveStorage(): Promise<{ storage: InMemoryStorage; liveBytes: string }> {
  const storage = new InMemoryStorage();
  await storage.mkdir(playbooksDir(DATA));
  const liveBytes = serializePlaybook({ ...emptyPlaybook(PID), entries: [LIVE] });
  await storage.write(PATH, liveBytes);
  return { storage, liveBytes };
}

const ref = (delta: unknown, destination = PATH) => ({
  kind: 'lesson' as const,
  id: 'c-lesson',
  personalityId: PID,
  destination,
  content: JSON.stringify(delta),
});
// A lesson promotion reads only storage and dataDir; the skill and Expression ports are unused.
const lessonOnlyDeps = (storage: InMemoryStorage) =>
  ({ storage, dataDir: DATA }) as unknown as PromoteDeps;
const deps = (storage: InMemoryStorage) => ({ storage, dataDir: DATA });

describe('R9 lesson shadow', () => {
  it('is byte-identical to what promoteLesson writes for the same candidate', async () => {
    const { storage } = await liveStorage();
    const delta = { add: [NEW], remove: [LIVE.id] };
    const c = await submitCandidate(storage, DATA, {
      kind: 'lesson',
      op: 'update',
      personalityId: PID,
      origin: 'nightly',
      destination: PATH,
      content: JSON.stringify(delta),
    });
    const shadow = await shadowForCandidate(
      { kind: 'lesson', id: c.id, personalityId: PID, destination: PATH, content: c.content },
      deps(storage),
    );
    const result = await promote(lessonOnlyDeps(storage), c.id);
    expect(result.ok).toBe(true);
    expect(shadow).toEqual({ path: PATH, content: await storage.read(PATH) });
    expect((await readCandidate(storage, DATA, c.id))?.status).toBe('promoted');
    // sourceCandidateId is stamped in both: the drift this test exists to catch.
    expect(shadow.content).toContain(`"sourceCandidateId": "${c.id}"`);
  });

  it('a remove delta drops the live lesson from the shadow', async () => {
    const { storage } = await liveStorage();
    const shadow = await shadowForCandidate(ref({ add: [], remove: [LIVE.id] }), deps(storage));
    expect(shadow).toEqual({ path: PATH, content: serializePlaybook(emptyPlaybook(PID)) });
  });

  it('treats an absent live playbook as empty', async () => {
    const shadow = await shadowForCandidate(
      ref({ add: [NEW], remove: [] }),
      deps(new InMemoryStorage()),
    );
    expect(shadow.path).toBe(PATH);
    expect(shadow.content).toContain(NEW.id);
  });

  it('throws on a corrupt live playbook instead of measuring against an empty one', async () => {
    const storage = new InMemoryStorage();
    await storage.mkdir(playbooksDir(DATA));
    await storage.write(PATH, '{not json');
    await expect(
      shadowForCandidate(ref({ add: [NEW], remove: [] }), deps(storage)),
    ).rejects.toBeInstanceOf(PlaybookCorruptError);
  });

  it('throws when the delta is stale against the live playbook, naming why', async () => {
    const { storage } = await liveStorage();
    await expect(
      shadowForCandidate(ref({ add: [], remove: ['l-nope00000000'] }), deps(storage)),
    ).rejects.toThrow(/stale against the live playbook: lesson l-nope00000000 is no longer/);
  });

  it('throws on content that is not a valid delta', async () => {
    const { storage } = await liveStorage();
    await expect(shadowForCandidate(ref({ add: [], remove: [] }), deps(storage))).rejects.toThrow(
      /not a valid delta/,
    );
  });

  it('refuses a destination that is not the personality playbook', async () => {
    const { storage } = await liveStorage();
    await expect(
      shadowForCandidate(ref({ add: [NEW], remove: [] }, '/ethos/skills/x.md'), deps(storage)),
    ).rejects.toThrow(/personality playbook/);
  });

  it('leaves the live playbook byte-identical, and the overlay refuses writes to it', async () => {
    const { storage, liveBytes } = await liveStorage();
    const shadow = await shadowForCandidate(ref({ add: [NEW], remove: [] }), deps(storage));
    const overlay = new OverlayStorage(storage, shadow);
    expect(await overlay.read(PATH)).toBe(shadow.content);
    await expect(overlay.write(PATH, 'x')).rejects.toBeInstanceOf(BoundaryError);
    expect(await storage.read(PATH)).toBe(liveBytes);
  });

  it('a real stale lesson is recorded as an incomplete replay and leaves pending_replay', async () => {
    const { storage, liveBytes } = await liveStorage();
    const c = await submitCandidate(storage, DATA, {
      kind: 'lesson',
      op: 'update',
      personalityId: PID,
      origin: 'nightly',
      destination: PATH,
      content: JSON.stringify({ add: [], remove: ['l-gone00000000'] }),
    });
    const { candidate, report } = await replayCandidate(
      {
        storage,
        dataDir: DATA,
        createArm: async () => {
          throw new Error('no case should run');
        },
        newSession: () => new InMemorySessionStore(),
        grader: {} as LLMProvider,
        runOptions: { dryRun: true, temperature: 0 },
        settings: { maxCases: 8, maxCostUsd: 0.5 },
        shadowFor: (cand) => shadowForCandidate(cand, deps(storage)),
      },
      c.id,
    );
    expect(report).toMatchObject({ verdict: 'incomplete', stopReason: 'error', cases: [] });
    expect(report.error).toMatch(/stale against the live playbook/);
    expect(candidate.status).toBe('pending_review');
    expect(await readReplayRun(storage, DATA, c.id, report.runId)).toMatchObject({
      error: report.error,
    });
    expect(await storage.read(PATH)).toBe(liveBytes);
  });
});
