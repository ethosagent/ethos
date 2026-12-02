// Experience flywheel B4 — the lesson auto-promotion policy (plan decision D-4). Split from
// `auto-promotion.test.ts` to keep that file under the test-size cap.
//
// The guarantee 'nothing learned goes live without a replay pass plus an auto resolution, or a
// human approval' is pinned for lessons by 'no lesson goes live without a pass verdict or a human'.

import { join } from 'node:path';
import { InMemorySessionStore } from '@ethosagent/core';
import { InMemoryStorage } from '@ethosagent/storage-fs';
import type { AgentEvent, CompletionChunk, LLMProvider } from '@ethosagent/types';
import { beforeEach, describe, expect, it } from 'vitest';
import { vetPromotedSkill } from '../../../skills/src/promotion-vet';
import { checkSkillFrontmatter } from '../../../skills/src/skill-compat';
import { SkillHistory, skillHistoryPromotePorts } from '../../../skills/src/skill-history';
import {
  type AutoPromotionKnobs,
  autoPromotionDecision,
  explainAutoPromotion,
  LEARNING_AUTO_PROMOTE_CODE,
  type ReplayAndResolveDeps,
  replayAndResolve,
  resolveAutoPromotion,
} from '../auto-promotion';
import { freezeCase } from '../cases';
import type { LearningObservability } from '../inbox';
import { playbookPath } from '../paths';
import {
  emptyPlaybook,
  lessonIdFor,
  type PlaybookEntry,
  parsePlaybook,
  serializePlaybook,
} from '../playbook';
import { lessonPromotionBytes } from '../promote-lesson';
import type { CreateReplayArm } from '../replay';
import { readCandidate, submitCandidate } from '../store';

const DATA = '/ethos';
const PID = 'scout';
const PB = playbookPath(DATA, PID);

let storage: InMemoryStorage;
let clock: number;
const now = () => {
  clock += 1000;
  return clock;
};

const bothAuto: AutoPromotionKnobs = { lessonPromotion: 'auto', approvalMode: 'auto' };

describe('lesson auto-promotion policy (D-4)', () => {
  it('lesson: review by default', () => {
    expect(explainAutoPromotion('lesson', {})).toEqual({
      mode: 'review',
      knob: 'experience.promotion',
    });
    expect(resolveAutoPromotion('lesson', {})).toBe('review');
  });

  it.each([
    ['review', 'user', 'review'],
    ['review', 'auto', 'review'],
    ['auto', 'user', 'review'],
    ['auto', 'auto', 'auto'],
  ] as const)(
    'lesson: experience.promotion %s + evolution_approval_mode %s -> %s',
    (lessonPromotion, approvalMode, expected) => {
      expect(explainAutoPromotion('lesson', { lessonPromotion, approvalMode })).toEqual({
        mode: expected,
        knob: 'experience.promotion',
      });
    },
  );

  it('lesson: auto needs both experience.promotion and evolution_approval_mode', () => {
    // Absent knobs never count as auto.
    expect(resolveAutoPromotion('lesson', { lessonPromotion: 'auto' })).toBe('review');
    expect(resolveAutoPromotion('lesson', { approvalMode: 'auto' })).toBe('review');
  });

  it('lesson ignores the skill knobs', () => {
    expect(resolveAutoPromotion('lesson', { promotion: 'auto', globalAutoApprove: true })).toBe(
      'review',
    );
    expect(resolveAutoPromotion('lesson', { ...bothAuto, promotion: 'review' })).toBe('auto');
  });

  it.each(['skill', 'expression', 'variant'] as const)(
    'the lesson knob does not reach a %s',
    (kind) => {
      expect(resolveAutoPromotion(kind, { lessonPromotion: 'auto' })).toBe('review');
    },
  );

  it('approvalMode alone still auto-applies an Expression', () => {
    // approvalMode alone still auto-applies an Expression (unchanged).
    expect(resolveAutoPromotion('expression', { approvalMode: 'auto' })).toBe('auto');
  });

  const lesson = { kind: 'lesson' as const, personalityId: PID };

  it.each(['personality', 'shared', undefined] as const)(
    'autoPromotionDecision: a lesson is personality-visible, so scope %s never blocks it',
    (scope) => {
      expect(
        autoPromotionDecision({ candidate: lesson, verdict: 'pass', mode: 'auto', scope }),
      ).toEqual({ promote: true, reason: null });
    },
  );

  it.each(['regress', 'incomplete', null] as const)(
    'autoPromotionDecision: a lesson with verdict %s needs a human',
    (verdict) => {
      expect(
        autoPromotionDecision({ candidate: lesson, verdict, mode: 'auto', scope: undefined })
          .promote,
      ).toBe(false);
    },
  );

  it('autoPromotionDecision: a lesson in review mode needs a human', () => {
    const candidate = lesson;
    expect(
      autoPromotionDecision({ candidate, verdict: 'pass', mode: 'review', scope: undefined })
        .promote,
    ).toBe(false);
  });
});

// --- replayAndResolve, end to end on InMemoryStorage -------------------------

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

/** Candidate says GOOD on the target; both arms say hello elsewhere → `pass`. */
function arms(regress: boolean): CreateReplayArm {
  return async ({ arm }) => ({
    loop: {
      async *run(_prompt, options): AsyncIterable<AgentEvent> {
        const caseId = options.sessionKey.split(':').at(-1);
        let text = 'hello';
        if (caseId === 'target') text = arm === 'candidate' ? 'GOOD' : 'weak';
        if (regress && arm === 'candidate' && caseId !== 'target') text = 'bye';
        yield { type: 'done', text, turnCount: 1 };
      },
    },
    dispose: async () => {},
  });
}

const unusedGrader: LLMProvider = {
  name: 'grader',
  model: 'grader',
  maxContextTokens: 8_192,
  supportsCaching: false,
  supportsThinking: false,
  async *complete(): AsyncIterable<CompletionChunk> {
    yield { type: 'text_delta', text: '0' };
  },
  async countTokens() {
    return 0;
  },
};

function deps(opts: {
  knobs: AutoPromotionKnobs;
  regress?: boolean;
  observability?: LearningObservability;
}): ReplayAndResolveDeps {
  const never = async (): Promise<never> => {
    throw new Error('a lesson never reaches the Expression path');
  };
  return {
    storage,
    dataDir: DATA,
    createArm: arms(opts.regress === true),
    newSession: () => new InMemorySessionStore(),
    grader: unusedGrader,
    runOptions: { dryRun: true, temperature: 0 },
    settings: { maxCases: 8, maxCostUsd: 0.5 },
    shadowFor: (c) => lessonPromotionBytes({ storage, dataDir: DATA }, c),
    now,
    promote: {
      storage,
      dataDir: DATA,
      liveSkillDir: () => join(DATA, 'skills'),
      skillScope: () => undefined,
      checkSkillFrontmatter,
      vetSkill: vetPromotedSkill,
      ...skillHistoryPromotePorts(new SkillHistory({ storage, dataDir: DATA, now })),
      expressions: { evolveExpression: never, revertExpression: never },
      now,
    },
    policyFor: async () => ({ knobs: opts.knobs, scope: undefined }),
    actor: 'cli',
    ...(opts.observability ? { observability: opts.observability } : {}),
  };
}

async function seedCases(): Promise<void> {
  for (const [id, at] of [
    ['target', '01'],
    ['reg-a', '02'],
    ['reg-b', '03'],
  ] as const) {
    await freezeCase(storage, DATA, {
      id,
      personalityId: PID,
      prompt: `prompt ${id}`,
      context: [],
      assertions: [{ kind: 'contains', value: id === 'target' ? 'GOOD' : 'hello' }],
      source: 'eval',
      sourceRef: `eval:${id}`,
      frozenAt: `2026-09-01T00:00:${at}.000Z`,
    });
  }
}

async function submitLesson(text = 'Check the date first.') {
  return submitCandidate(
    storage,
    DATA,
    {
      kind: 'lesson',
      op: 'update',
      personalityId: PID,
      origin: 'nightly',
      destination: PB,
      content: JSON.stringify({ add: [entry(text)], remove: [] }),
      targetCaseIds: ['target'],
    },
    now,
  );
}

/** A valid live playbook with one entry; returns its bytes. */
async function seedPlaybook(): Promise<string> {
  const bytes = serializePlaybook({ ...emptyPlaybook(PID), entries: [entry('Existing lesson.')] });
  await storage.mkdir(join(DATA, 'learning', 'playbooks'));
  await storage.write(PB, bytes);
  return bytes;
}

type AuditRow = Parameters<LearningObservability['recordSafetyApproval']>[0];

beforeEach(() => {
  storage = new InMemoryStorage();
  clock = Date.parse('2026-09-13T00:00:00.000Z');
});

describe('replayAndResolve — lessons', () => {
  it('lesson: pass verdict under both knobs auto-promotes into the playbook', async () => {
    await seedCases();
    const before = await seedPlaybook();
    const c = await submitLesson();

    const result = await replayAndResolve(deps({ knobs: bothAuto }), c.id);

    expect(result.report.verdict).toBe('pass');
    expect(result.promotion?.ok).toBe(true);
    expect((await readCandidate(storage, DATA, c.id))?.status).toBe('promoted');
    const live = await storage.read(PB);
    expect(live).not.toBe(before);
    expect(
      parsePlaybook(live, PID)
        .entries.map((e) => e.text)
        .sort(),
    ).toEqual(['Check the date first.', 'Existing lesson.']);
  });

  it('lesson: regress verdict never promotes even when auto', async () => {
    await seedCases();
    const before = await seedPlaybook();
    const c = await submitLesson();

    const result = await replayAndResolve(deps({ knobs: bothAuto, regress: true }), c.id);

    expect(result.report.verdict).toBe('regress');
    expect(result.promotion).toBeNull();
    expect(await storage.read(PB)).toBe(before);
    expect((await readCandidate(storage, DATA, c.id))?.status).not.toBe('promoted');
  });

  it('lesson auto promotion writes one learning.auto_promote row with knob experience.promotion', async () => {
    await seedCases();
    await seedPlaybook();
    const rows: AuditRow[] = [];
    const c = await submitLesson();

    await replayAndResolve(
      deps({ knobs: bothAuto, observability: { recordSafetyApproval: (r) => rows.push(r) } }),
      c.id,
    );

    expect(rows).toHaveLength(1);
    expect(rows[0]?.code).toBe(LEARNING_AUTO_PROMOTE_CODE);
    expect(rows[0]?.details).toMatchObject({
      kind: 'lesson',
      personalityId: PID,
      knob: 'experience.promotion',
      verdict: 'pass',
      scope: null,
      reason: `experience.promotion resolved auto; a lesson in ${PID}'s playbook, visible only to ${PID}`,
    });
  });

  // The enforcer of the shared guarantee 'nothing learned goes live without a replay pass plus an
  // auto resolution, or a human approval', for lessons (plan D-4, global constraints).
  // verdict regress (a worse candidate), incomplete (no frozen cases to replay) and pass, each
  // under every knob set; a null verdict (never replayed) is checked on the pure decision below.
  const knobSets: AutoPromotionKnobs[] = [
    {},
    { lessonPromotion: 'auto' },
    { approvalMode: 'auto' },
    { lessonPromotion: 'review', approvalMode: 'auto' },
    { lessonPromotion: 'auto', approvalMode: 'user' },
    bothAuto,
    { ...bothAuto, promotion: 'auto', globalAutoApprove: true },
  ];
  const pinCases = (['regress', 'incomplete', 'pass'] as const).flatMap((verdict) =>
    knobSets.map((knobs) => [verdict, knobs] as const),
  );

  it.each(pinCases)(
    'no lesson goes live without a pass verdict or a human: %s',
    async (verdict, knobs) => {
      if (verdict !== 'incomplete') await seedCases();
      const before = await seedPlaybook();
      const c = await submitLesson();
      const autoResolved = resolveAutoPromotion('lesson', knobs) === 'auto';

      const result = await replayAndResolve(deps({ knobs, regress: verdict === 'regress' }), c.id);

      expect(result.report.verdict).toBe(verdict);
      if (verdict === 'pass' && autoResolved) {
        expect(result.promotion?.ok).toBe(true);
        expect(await storage.read(PB)).not.toBe(before);
      } else {
        expect(result.promotion).toBeNull();
        expect(await storage.read(PB)).toBe(before);
        expect((await readCandidate(storage, DATA, c.id))?.status).not.toBe('promoted');
      }
    },
  );

  it.each(['auto', 'review'] as const)(
    'no lesson goes live without a pass verdict or a human: never replayed, mode %s',
    (mode) => {
      expect(
        autoPromotionDecision({
          candidate: { kind: 'lesson', personalityId: PID },
          verdict: null,
          mode,
          scope: 'personality',
        }).promote,
      ).toBe(false);
    },
  );
});
