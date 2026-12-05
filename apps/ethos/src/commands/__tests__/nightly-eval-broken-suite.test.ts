// Plan 02 U12 at the orchestrator: a listed eval suite that does not load is
// skipped with a warning by `evalTasksForLearning`, so `learning.freezeCases`
// does not throw and the `replay` step is not marked failed.

import { join } from 'node:path';
import { listCases } from '@ethosagent/learning-inbox';
import { type NightlyPassDeps, runNightlyPass } from '@ethosagent/nightly-loop';
import { InMemoryStorage } from '@ethosagent/storage-fs';
import type { PersonalityConfig } from '@ethosagent/types';
import { createEvalSuiteCache, freezeNightlyCases } from '@ethosagent/wiring';
import { describe, expect, it } from 'vitest';
// Relative on purpose: a test fixture, not part of the package's API.
import {
  idsInSplit,
  writeBank,
} from '../../../../../packages/wiring/src/__tests__/eval-bank-fixture';
import { nightlyCaseFreeze } from '../nightly';

const DATA = '/ethos';
const PID = 'tutor';

function depsWith(learning: NightlyPassDeps['learning']): NightlyPassDeps {
  const gatedOff = async (): Promise<never> => {
    throw new Error('gated off in this test');
  };
  return {
    readLivingSoul: async () => ({ core: 'I teach.', expression: 'I speak plainly.' }),
    gatherEvidence: async () => ({
      recentPrompts: [],
      evidenceDigest: '',
      windowStart: '2026-12-04T00:00:00.000Z',
      windowEnd: '2026-12-05T00:00:00.000Z',
      elapsedHours: 24,
    }),
    scoreAlignment: gatedOff,
    readJudgeStreak: async () => 0,
    writeJudgeStreak: async () => {},
    draftExpression: gatedOff,
    submitExpression: gatedOff,
    learning,
    readMemory: async () => ({ memory: '', user: '' }),
    consolidate: async () => ({ memory: '', user: '' }),
    applyMemoryUpdates: async () => {},
    readState: async () => null,
    writeState: async () => {},
  };
}

describe('ethos nightly — a broken listed eval suite (U12)', () => {
  it('runs the replay step and freezes the healthy suite', async () => {
    const storage = new InMemoryStorage();
    await storage.mkdir(join(DATA, 'personalities', PID));
    await storage.write(join(DATA, 'personalities', PID, 'SOUL.md'), '# Core\nI teach.\n');
    const suitesRoot = join(DATA, 'evals', 'suites');
    const healthy = idsInSplit(PID, 'lessons', 'ok', 'train', 2);
    await writeBank(storage, suitesRoot, 'healthy', PID, 'lessons', [
      ...healthy.map((id) => ({ id, prompt: `explain ${id}`, expected: 'because' })),
    ]);
    const [brokenId] = idsInSplit(PID, 'lessons', 'bad', 'train', 1);
    await writeBank(storage, suitesRoot, 'broken', PID, 'lessons', [
      { id: brokenId ?? '', prompt: 'p', expected: 'x' },
    ]);
    await storage.write(
      join(suitesRoot, 'broken', 'tasks', brokenId?.split('/')[2] ?? '', 'task.yaml'),
      'schemaVersion: 1\nid: nope\n',
    );
    const configs: Record<string, PersonalityConfig> = {
      [PID]: { id: PID, name: 'Tutor', soulFile: join(DATA, 'personalities', PID, 'SOUL.md') },
    };
    const ctx = { storage, dataDir: DATA, personalities: { get: (id: string) => configs[id] } };
    const warnings: string[] = [];
    const evalSuiteCache = createEvalSuiteCache();

    const result = await runNightlyPass(
      PID,
      depsWith({
        enabled: true,
        budget: { take: () => true },
        freezeCases: async (id) =>
          nightlyCaseFreeze(
            await freezeNightlyCases(ctx, {
              personalityId: id,
              config: {
                evalSuite: { suites: ['broken', 'healthy'], nightly: { enabled: true } },
              },
              evalSuiteCache,
              onWarn: (m) => warnings.push(m),
            }),
          ),
        pendingReplay: async () => [],
        replay: async () => ({ verdict: 'incomplete', promoted: false }),
      }),
      { judge: false, expression: false },
    );

    expect(result.steps.find((s) => s.step === 'replay')?.status).toBe('ran');
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('"broken"');
    const refs = (await listCases(storage, DATA, PID)).map((c) => c.sourceRef).sort();
    expect(refs).toEqual(healthy.map((id) => `eval:${id}`).sort());
  });
});
