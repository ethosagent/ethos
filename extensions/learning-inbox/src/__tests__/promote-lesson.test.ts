// Experience flywheel B2: `lesson` candidates through submitCandidate, promote() and rollback().

import { join } from 'node:path';
import { FilePersonalityRegistry } from '@ethosagent/personalities';
import { liveSkillDir } from '@ethosagent/skill-evolver';
import { InMemoryStorage } from '@ethosagent/storage-fs';
import { beforeEach, describe, expect, it } from 'vitest';
import { vetPromotedSkill } from '../../../skills/src/promotion-vet';
import { checkSkillFrontmatter } from '../../../skills/src/skill-compat';
import { SkillHistory, skillHistoryPromotePorts } from '../../../skills/src/skill-history';
import { autoPromotionDecision, explainAutoPromotion } from '../auto-promotion';
import { playbookPath } from '../paths';
import {
  emptyPlaybook,
  lessonIdFor,
  type PlaybookEntry,
  parsePlaybook,
  serializePlaybook,
} from '../playbook';
import {
  checkRollback,
  type PromoteDeps,
  promote,
  promotionRecordPath,
  rollback,
} from '../promote';
import { assertNever, readCandidate, submitCandidate, updateCandidate } from '../store';

const DATA = '/ethos';
const PID = 'scout';
const PB = playbookPath(DATA, PID);

let storage: InMemoryStorage;
let history: SkillHistory;
let evolveCalls: number;
let clock: number;
const now = () => {
  clock += 1000;
  return clock;
};

function deps(): PromoteDeps {
  const registry = new FilePersonalityRegistry(storage, DATA);
  return {
    storage,
    dataDir: DATA,
    liveSkillDir,
    skillScope: () => undefined,
    checkSkillFrontmatter,
    vetSkill: vetPromotedSkill,
    ...skillHistoryPromotePorts(history),
    expressions: {
      evolveExpression: async (...a) => {
        evolveCalls += 1;
        return registry.evolveExpression(...a);
      },
      revertExpression: async (...a) => {
        evolveCalls += 1;
        return registry.revertExpression(...a);
      },
    },
    now,
  };
}

function entry(text: string): PlaybookEntry {
  const scope = { kind: 'personality' } as const;
  return {
    id: lessonIdFor(text, scope),
    text,
    scope,
    sourceSessionIds: ['s1'],
    sourceCandidateId: null,
    createdAt: '2026-09-13T00:00:00.000Z',
  };
}

async function submitLesson(
  delta: { add: PlaybookEntry[]; remove: string[] },
  destination = PB,
  content = JSON.stringify(delta),
) {
  return submitCandidate(
    storage,
    DATA,
    { kind: 'lesson', op: 'update', personalityId: PID, origin: 'nightly', destination, content },
    now,
  );
}

async function livePlaybook() {
  return parsePlaybook(await storage.read(PB), PID);
}

beforeEach(() => {
  storage = new InMemoryStorage();
  clock = Date.parse('2026-09-13T00:00:00.000Z');
  evolveCalls = 0;
  history = new SkillHistory({ storage, dataDir: DATA, now });
});

describe('promote — lessons', () => {
  it('R9 lesson never reaches the Expression path', async () => {
    const c = await submitLesson({ add: [entry('Check the date first.')], remove: [] });
    const result = await promote(deps(), c.id);

    expect(result.ok).toBe(true);
    expect(evolveCalls).toBe(0);
    const pb = await livePlaybook();
    expect(pb.entries).toHaveLength(1);
    expect(pb.entries[0]?.sourceCandidateId).toBe(c.id);
    expect((await readCandidate(storage, DATA, c.id))?.status).toBe('promoted');
  });

  it('lesson can only land on playbookPath', async () => {
    const dest = join(DATA, 'skills', 'x.md');
    const c = await submitLesson({ add: [entry('Check the date first.')], remove: [] }, dest);
    const result = await promote(deps(), c.id);

    expect(result.ok === false && result.code).toBe('invalid');
    expect(await storage.exists(dest)).toBe(false);
    expect(await storage.exists(PB)).toBe(false);
    expect(await storage.exists(promotionRecordPath(DATA, c.id))).toBe(false);
    expect((await readCandidate(storage, DATA, c.id))?.status).toBe('invalid');
  });

  it('malformed delta content is invalid', async () => {
    const c = await submitLesson({ add: [], remove: [] }, PB, 'not json');
    const result = await promote(deps(), c.id);
    expect(result.ok === false && result.code).toBe('invalid');
    expect(await storage.exists(PB)).toBe(false);
  });

  it('corrupt live playbook refuses and leaves the bytes unchanged', async () => {
    await storage.mkdir(join(DATA, 'learning', 'playbooks'));
    await storage.write(PB, '{"version":1,"personalityId":"scout","entries":[{"bad":1}]}');
    const before = await storage.read(PB);
    const c = await submitLesson({ add: [entry('Check the date first.')], remove: [] });

    const result = await promote(deps(), c.id);

    expect(result.ok).toBe(false);
    expect(await storage.read(PB)).toBe(before);
    expect(await storage.exists(promotionRecordPath(DATA, c.id))).toBe(false);
    expect((await readCandidate(storage, DATA, c.id))?.status).toBe('pending_replay');
  });

  it('stale when a removed lesson is gone', async () => {
    const c = await submitLesson({ add: [], remove: [entry('Gone.').id] });
    const result = await promote(deps(), c.id);
    expect(result.ok === false && result.code).toBe('stale');
    expect(await storage.exists(PB)).toBe(false);
  });

  it('two lesson candidates promote in either order', async () => {
    const a = await submitLesson({ add: [entry('Lesson A.')], remove: [] });
    const b = await submitLesson({ add: [entry('Lesson B.')], remove: [] });
    expect((await promote(deps(), b.id)).ok).toBe(true);
    expect((await promote(deps(), a.id)).ok).toBe(true);
    expect((await livePlaybook()).entries.map((e) => e.text).sort()).toEqual([
      'Lesson A.',
      'Lesson B.',
    ]);
  });

  it('promote then rollback restores the exact prior bytes (record shape round-trip)', async () => {
    const keep = entry('Keep me.');
    const drop = entry('Drop me.');
    const seeded = serializePlaybook({ ...emptyPlaybook(PID), entries: [keep, drop] });
    await storage.mkdir(join(DATA, 'learning', 'playbooks'));
    await storage.write(PB, seeded);
    const c = await submitLesson({ add: [entry('New one.')], remove: [drop.id] });

    const promoted = await promote(deps(), c.id);
    expect(promoted.ok).toBe(true);
    expect(await storage.read(PB)).not.toBe(seeded);
    const record = promoted.ok ? promoted.record : null;
    expect(record?.kind).toBe('lesson');

    const rolled = await rollback(deps(), c.id);
    expect(rolled.ok).toBe(true);
    expect(await storage.read(PB)).toBe(seeded);
    expect((await readCandidate(storage, DATA, c.id))?.status).toBe('rolled_back');
  });

  it('rollback removes only its own entry', async () => {
    const a = await submitLesson({ add: [entry('Lesson A.')], remove: [] });
    const b = await submitLesson({ add: [entry('Lesson B.')], remove: [] });
    await promote(deps(), a.id);
    await promote(deps(), b.id);

    expect((await rollback(deps(), a.id)).ok).toBe(true);
    expect((await livePlaybook()).entries.map((e) => e.text)).toEqual(['Lesson B.']);
  });

  it('rollback refuses live_edited when the entry is gone or changed', async () => {
    const c = await submitLesson({ add: [entry('Lesson A.')], remove: [] });
    await promote(deps(), c.id);
    await storage.write(PB, serializePlaybook(emptyPlaybook(PID)));

    const check = await checkRollback(deps(), c.id);
    expect(check.ok === false && check.code).toBe('live_edited');
    const rolled = await rollback(deps(), c.id);
    expect(rolled.ok === false && rolled.code).toBe('live_edited');
    expect((await readCandidate(storage, DATA, c.id))?.status).toBe('promoted');
  });

  it('rollback refuses a corrupt playbook without writing', async () => {
    const c = await submitLesson({ add: [entry('Lesson A.')], remove: [] });
    await promote(deps(), c.id);
    await storage.write(PB, 'garbage');
    const rolled = await rollback(deps(), c.id);
    expect(rolled.ok).toBe(false);
    expect(await storage.read(PB)).toBe('garbage');
  });

  it('a retried promote converges through the record', async () => {
    const drop = entry('Drop me.');
    await storage.mkdir(join(DATA, 'learning', 'playbooks'));
    await storage.write(PB, serializePlaybook({ ...emptyPlaybook(PID), entries: [drop] }));
    const c = await submitLesson({ add: [entry('Lesson A.')], remove: [drop.id] });
    expect((await promote(deps(), c.id)).ok).toBe(true);
    // A crash after the live write left the candidate pending; the removed id is gone from the file.
    await updateCandidate(storage, DATA, c.id, { status: 'pending_review', actor: 'test' }, now);

    const again = await promote(deps(), c.id);

    expect(again.ok).toBe(true);
    expect((await livePlaybook()).entries.map((e) => e.text)).toEqual(['Lesson A.']);
  });

  it('R9 lesson never auto-promotes', () => {
    expect(
      explainAutoPromotion('lesson', {
        approvalMode: 'auto',
        promotion: 'auto',
        globalAutoApprove: true,
      }),
    ).toEqual({ mode: 'review', knob: null });
    expect(
      autoPromotionDecision({
        candidate: { kind: 'lesson', personalityId: PID },
        verdict: 'pass',
        mode: 'auto',
        scope: 'personality',
      }).promote,
    ).toBe(false);
  });

  it('unknown kind throws', () => {
    expect(() => assertNever('bogus' as never, 'candidate kind')).toThrow(/bogus/);
  });
});
