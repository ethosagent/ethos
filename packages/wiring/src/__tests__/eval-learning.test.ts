// Plan 02 F4 — the eval → learning seam: the U11 gate on `freezeNightlyCases`,
// the kanban-first freeze order, and `evalOutcomeSignals` (U10). Held-out
// isolation (D8.1/D8.2) is pinned by `heldout-never-reaches-learning.test.ts`.

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { EvalAttemptRow } from '@ethosagent/eval-store';
import { KanbanStore } from '@ethosagent/kanban-store';
import { CASE_FREEZE_BATCH, listCases } from '@ethosagent/learning-inbox';
import { FsStorage, InMemoryStorage } from '@ethosagent/storage-fs';
import type { PersonalityConfig, Storage } from '@ethosagent/types';
import { afterEach, describe, expect, it } from 'vitest';
import { evalOutcomeSignals } from '../eval-learning';
import { freezeNightlyCases } from '../learning-pipeline';
import { idsInSplit, writeBank } from './eval-bank-fixture';

const PID = 'tutor';

function personalitiesAt(dataDir: string) {
  const configs: Record<string, PersonalityConfig> = {
    [PID]: { id: PID, name: 'Tutor', soulFile: join(dataDir, 'personalities', PID, 'SOUL.md') },
  };
  return { get: (id: string) => configs[id] };
}

async function seedSoul(storage: Storage, dataDir: string): Promise<void> {
  await storage.mkdir(join(dataDir, 'personalities', PID));
  await storage.write(join(dataDir, 'personalities', PID, 'SOUL.md'), '# Core\nI teach.\n');
}

async function seedBank(storage: Storage, dataDir: string, n = 2): Promise<string[]> {
  const ids = idsInSplit(PID, 'lessons', 'train', 'train', n);
  await writeBank(
    storage,
    join(dataDir, 'evals', 'suites'),
    PID,
    PID,
    'lessons',
    ids.map((id) => ({ id, prompt: `explain ${id}`, expected: 'because' })),
  );
  return ids;
}

describe('freezeNightlyCases U11 gate (eval tasks reach learning only when asked)', () => {
  const DATA = '/ethos';

  async function freezeWith(config: Parameters<typeof freezeNightlyCases>[1]['config']) {
    const storage = new InMemoryStorage();
    await seedSoul(storage, DATA);
    const trainIds = await seedBank(storage, DATA);
    await freezeNightlyCases(
      { storage, dataDir: DATA, personalities: personalitiesAt(DATA) },
      { personalityId: PID, config },
    );
    const refs = (await listCases(storage, DATA, PID)).map((c) => c.sourceRef);
    return { refs, trainIds };
  }

  it('evals off: no eval case, even with the suite listed', async () => {
    const { refs } = await freezeWith({ evalSuite: { suites: [PID] } });
    expect(refs).toEqual([]);
  });

  it('no config: no eval case (learning as before F4)', async () => {
    const { refs } = await freezeWith(undefined);
    expect(refs).toEqual([]);
  });

  it('suite not listed: no eval case, even with nightly on', async () => {
    const { refs } = await freezeWith({
      evalSuite: { suites: ['someone-else'], nightly: { enabled: true } },
    });
    expect(refs).toEqual([]);
  });

  it('nightly on and the suite listed: the train tasks become eval cases', async () => {
    const { refs, trainIds } = await freezeWith({
      evalSuite: { suites: [PID], nightly: { enabled: true } },
    });
    expect([...refs].sort()).toEqual(trainIds.map((id) => `eval:${id}`).sort());
  });

  it('weekly on alone also opens the gate', async () => {
    const { refs, trainIds } = await freezeWith({
      evalSuite: { suites: [PID], weekly: { enabled: true } },
    });
    expect(refs).toHaveLength(trainIds.length);
  });
});

describe('freeze order: kanban before eval (CASE_FREEZE_BATCH is not starved)', () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it('with more than a batch of kanban candidates, every frozen case is kanban', async () => {
    dir = mkdtempSync(join(tmpdir(), 'ethos-eval-order-'));
    const dataDir = join(dir, '.ethos');
    const storage = new FsStorage();
    await seedSoul(storage, dataDir);
    await seedBank(storage, dataDir, 3);
    const boardPath = join(dataDir, 'board.db');
    const board = new KanbanStore(boardPath);
    try {
      for (let i = 0; i < CASE_FREEZE_BATCH + 2; i += 1) {
        const t = board.createTask({
          title: `ticket ${i}`,
          body: 'do it',
          assignee: PID,
          acceptanceCriteria: 'it is done',
        });
        board.updateStatus(t.id, 'done');
      }
    } finally {
      board.close();
    }

    const result = await freezeNightlyCases(
      { storage, dataDir, personalities: personalitiesAt(dataDir) },
      {
        personalityId: PID,
        kanbanDbPath: boardPath,
        config: { evalSuite: { suites: [PID], nightly: { enabled: true } } },
      },
    );

    const cases = await listCases(storage, dataDir, PID);
    expect(result.frozen).toHaveLength(CASE_FREEZE_BATCH);
    expect(cases.map((c) => c.source)).toEqual(Array(CASE_FREEZE_BATCH).fill('kanban'));
  });
});

describe('evalOutcomeSignals (U10)', () => {
  const RUN = 'run-7';

  function row(over: Partial<EvalAttemptRow>): EvalAttemptRow {
    return {
      attemptId: `a-${over.taskId ?? 'x'}-${over.attempt ?? 0}`,
      runId: RUN,
      suiteId: 'tutor',
      taskId: 'tutor/lessons/t1',
      split: 'train',
      source: 'authored',
      attempt: 0,
      outcome: 'pass',
      score: 1,
      inputTokens: 1,
      outputTokens: 1,
      costUsd: 0,
      latencyMs: 1,
      toolCalls: 0,
      infraRetries: 0,
      seed: 1,
      checkerDetail: 'answer did not match: the secret transcript text',
      createdAt: Date.UTC(2026, 11, 5),
      ...over,
    };
  }

  function signalsFor(rows: EvalAttemptRow[]) {
    return evalOutcomeSignals(RUN, { attempts: () => rows });
  }

  it('uses train attempts only: held-out and public are excluded', () => {
    const signals = signalsFor([
      row({ taskId: 'tutor/lessons/train' }),
      row({ taskId: 'tutor/lessons/held', split: 'heldout' }),
      row({ taskId: 'tutor/lessons/pub', source: 'public' }),
    ]);
    expect(signals.map((s) => s.sessionId)).toEqual([`eval:${RUN}:tutor/lessons/train`]);
  });

  it('skips infra_error attempts and maps pass/fail to polarity', () => {
    const signals = signalsFor([
      row({ taskId: 'tutor/lessons/a', outcome: 'pass' }),
      row({ taskId: 'tutor/lessons/b', outcome: 'fail' }),
      row({ taskId: 'tutor/lessons/c', outcome: 'infra_error' }),
      row({ taskId: 'tutor/lessons/d', outcome: 'timeout' }),
    ]);
    expect(signals.map((s) => [s.sessionId.split(':').at(-1), s.polarity])).toEqual([
      ['tutor/lessons/a', 'success'],
      ['tutor/lessons/b', 'failure'],
      ['tutor/lessons/d', 'failure'],
    ]);
  });

  it('is a session-level eval signal: source eval, messageId null, ISO observedAt', () => {
    const [signal] = signalsFor([row({})]);
    expect(signal).toMatchObject({
      source: 'eval',
      sessionId: `eval:${RUN}:tutor/lessons/t1`,
      messageId: null,
      observedAt: new Date(Date.UTC(2026, 11, 5)).toISOString(),
    });
    expect(signal?.confidence).toBeGreaterThan(0);
    expect(signal?.confidence).toBeLessThanOrEqual(1);
  });

  it('evidence names the task and outcome only, redacted and capped at 200 characters', () => {
    const longId = `tutor/lessons/${'x'.repeat(300)}`;
    const [long, plain] = signalsFor([
      row({ taskId: longId }),
      row({ taskId: 'tutor/lessons/t1', outcome: 'fail' }),
    ]);
    expect(long?.evidence.length).toBeLessThanOrEqual(200);
    expect(plain?.evidence).toContain('tutor/lessons/t1');
    expect(plain?.evidence).toContain('fail');
    expect(plain?.evidence).not.toContain('secret transcript');
  });

  it('redacts PII in a task id (evidenceOf, the flywheel PII boundary)', () => {
    const [signal] = signalsFor([row({ taskId: 'tutor/lessons/mail-bob@example.com' })]);
    expect(signal?.evidence).not.toContain('bob@example.com');
  });
});
