// Experience flywheel B3: the replay shadow for a lesson candidate (R9).
//
// The shadow is the bytes the live playbook WOULD have after promotion, at the
// personality's playbook path. A corrupt live playbook or a stale delta throws,
// the same way an Expression candidate with no SOUL.md does: `replayCandidate`
// lets it propagate rather than measuring against a wrong baseline.

import {
  applyLessonDelta,
  emptyPlaybook,
  lessonIdFor,
  OverlayStorage,
  PlaybookCorruptError,
  type PlaybookEntry,
  parsePlaybook,
  playbookPath,
  playbooksDir,
  serializePlaybook,
} from '@ethosagent/learning-inbox';
import { InMemoryStorage } from '@ethosagent/storage-fs';
import { BoundaryError } from '@ethosagent/types';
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

const ref = (delta: unknown) => ({
  kind: 'lesson' as const,
  personalityId: PID,
  destination: PATH,
  content: JSON.stringify(delta),
});

describe('R9 lesson shadow', () => {
  it('is the live playbook with the delta applied, at the playbook path', async () => {
    const { storage, liveBytes } = await liveStorage();
    const shadow = await shadowForCandidate(ref({ add: [NEW], remove: [] }), { storage });
    expect(Array.isArray(shadow)).toBe(false);
    const applied = applyLessonDelta(parsePlaybook(liveBytes, PID), { add: [NEW], remove: [] });
    if (!applied.ok) throw new Error('fixture delta must apply');
    expect(shadow).toEqual({ path: PATH, content: serializePlaybook(applied.playbook) });
  });

  it('a remove delta drops the live lesson from the shadow', async () => {
    const { storage } = await liveStorage();
    const shadow = await shadowForCandidate(ref({ add: [], remove: [LIVE.id] }), { storage });
    expect(shadow).toEqual({ path: PATH, content: serializePlaybook(emptyPlaybook(PID)) });
  });

  it('treats an absent live playbook as empty', async () => {
    const shadow = await shadowForCandidate(ref({ add: [NEW], remove: [] }), {
      storage: new InMemoryStorage(),
    });
    expect(shadow).toEqual({
      path: PATH,
      content: serializePlaybook({ ...emptyPlaybook(PID), entries: [NEW] }),
    });
  });

  it('throws on a corrupt live playbook instead of measuring against an empty one', async () => {
    const storage = new InMemoryStorage();
    await storage.mkdir(playbooksDir(DATA));
    await storage.write(PATH, '{not json');
    await expect(
      shadowForCandidate(ref({ add: [NEW], remove: [] }), { storage }),
    ).rejects.toBeInstanceOf(PlaybookCorruptError);
  });

  it('throws when the delta is stale against the live playbook', async () => {
    const { storage } = await liveStorage();
    await expect(
      shadowForCandidate(ref({ add: [], remove: ['l-nope00000000'] }), { storage }),
    ).rejects.toThrow(/lesson delta is stale against the live playbook/);
  });

  it('throws on content that is not a valid delta', async () => {
    const { storage } = await liveStorage();
    await expect(shadowForCandidate(ref({ add: [], remove: [] }), { storage })).rejects.toThrow(
      /not a valid lesson delta/,
    );
  });

  it('throws when the candidate names no personality', async () => {
    const { storage } = await liveStorage();
    await expect(
      shadowForCandidate(
        { kind: 'lesson', destination: PATH, content: JSON.stringify({ add: [NEW], remove: [] }) },
        { storage },
      ),
    ).rejects.toThrow(/personalityId/);
  });

  it('leaves the live playbook byte-identical, and the overlay refuses writes to it', async () => {
    const { storage, liveBytes } = await liveStorage();
    const shadow = await shadowForCandidate(ref({ add: [NEW], remove: [] }), { storage });
    const overlay = new OverlayStorage(storage, shadow);
    expect(await overlay.read(PATH)).toBe((shadow as { content: string }).content);
    await expect(overlay.write(PATH, 'x')).rejects.toBeInstanceOf(BoundaryError);
    expect(await storage.read(PATH)).toBe(liveBytes);
  });
});
