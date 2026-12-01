// Plan 05 Task G2, risk R2 end to end: held-out task text (prompt, response) must not reach the
// mutator's input, the archive, any read view that `evolution.*` RPCs return, or the inbox candidate.
// Enforcers: `buildMutatorInput` (extensions/harness-evolution/src/mutator-input.ts), `recordEvaluation`
// (store.ts refuses held-out feedback), `heldout-step.ts` (stores scores only). The canary rides on the
// held-out split's prompt and response; the train split carries none.

import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { EvalSuitePort, MutatorInput } from '@ethosagent/harness-evolution';
import { serializeLivingSoul } from '@ethosagent/personalities';
import { FsStorage } from '@ethosagent/storage-fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createHarness } from '../harness';
import { createVariantInbox } from '../harness-inbox';

const CANARY = 'CANARY-HELDOUT-7f3a9c';
let home: string;
let logCalls: unknown[][] = [];

beforeEach(() => {
  logCalls = [];
  home = mkdtempSync(join(tmpdir(), 'ethos-canary-'));
  const dir = join(home, 'personalities', 'coder');
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'SOUL.md'),
    serializeLivingSoul({ core: 'Core.\n', expression: 'Be brief.\n', learningLog: [] }),
  );
  writeFileSync(join(dir, 'toolset.yaml'), '- read_file\n- terminal\n');
  writeFileSync(join(dir, 'config.yaml'), 'name: Coder\nmodel: m\n');
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

const HELDOUT = Array.from({ length: 10 }, (_, i) => `h${i}`);
const suite: EvalSuitePort = {
  async resolve(personalityId) {
    return { suiteId: 's', version: 'v1', personalityId };
  },
  async tasks(_s, split) {
    return split === 'train'
      ? [{ id: 't1', split: 'train', prompt: 'train prompt' }]
      : HELDOUT.map((id) => ({ id, split: 'heldout' as const, prompt: `${CANARY} prompt` }));
  },
  async run(input) {
    const better = input.variant.shadows.some((s) => (s.content ?? '').includes('Wow'));
    const ids = input.taskIds ?? (input.split === 'train' ? ['t1'] : HELDOUT);
    const heldout = input.split === 'heldout';
    return {
      suite: input.suite,
      split: input.split,
      scores: ids.map((taskId) => ({
        taskId,
        score: better ? 1 : 0.4,
        passed: better,
        method: 'contains',
        verified: false,
        feedback: heldout ? null : 'train feedback',
        response: heldout ? `${CANARY} response` : 'train response',
        toolCalls: [],
        costUsd: 0.01,
        error: null,
        flags: [],
      })),
      totalCostUsd: 0.02,
      stoppedBy: 'complete' as const,
    };
  },
};

describe('R2 held-out canary', () => {
  it('appears in no mutator input, archive byte, view, diff or candidate', async () => {
    const seen: MutatorInput[] = [];
    const storage = new FsStorage();
    const h = createHarness({
      settings: {
        enabled: true,
        personalities: ['coder'],
        evalMode: 'dry',
        mutatorModel: '',
        maxGenerations: 2,
        childrenPerGeneration: 2,
        smokeTasks: 1,
        maxTrainTasks: 10,
        maxCostUsdPerGeneration: 2,
        maxCostUsdPerRun: 10,
        patience: 3,
        heldout: {
          perRun: 2,
          maxQueriesPerVersion: 20,
          minDelta: 0.03,
          minVerifiedShare: 0,
          maxCostRatio: 1.25,
        },
      },
      wiringConfig: { model: 'm' } as never,
      storage,
      dataDir: home,
      workingDir: home,
      log: {
        info: (...a: unknown[]) => logCalls.push(a),
        warn: (...a: unknown[]) => logCalls.push(a),
        error: (...a: unknown[]) => logCalls.push(a),
      } as never,
      personalityKind: async () => 'user',
      createLLM: async () => {
        throw new Error('scripted');
      },
      inbox: createVariantInbox({ storage, dataDir: home }),
      overrides: {
        suite: () => suite,
        mutator: {
          propose: async (input) => {
            seen.push(input);
            return { kind: 'expression.rewrite', text: `Wow ${seen.length}.\n`, rationale: 'r' };
          },
        },
        loopFactory: async () => ({
          loop: {} as never,
          runOptions: { dryRun: true, temperature: 0 },
          dispose: async () => {},
        }),
        checks: { validate: async () => ({ ok: true }) },
      },
    });
    const req = { tasksPath: 't', expectedPath: 'e' };
    const run = await h.run('coder', req);
    const win = run.contenders.find((c) => c.wins);
    expect(win).toBeDefined(); // the held-out step really ran: the canary had its chance to leak
    const sent = await h.send(win?.variantId ?? '', req);

    const outputs: unknown[] = [
      seen,
      run,
      sent,
      await h.status('coder'),
      await h.tree('coder'),
      await h.metrics('coder'),
      await h.overview('coder'),
      await h.lineage('coder'),
    ];
    for (const n of (await h.tree('coder')).nodes) {
      outputs.push(await h.show(n.id), await h.detail(n.id));
      if (n.depth > 0) outputs.push(await h.diff(n.id));
    }
    expect(seen.length).toBeGreaterThan(0);
    expect(JSON.stringify(outputs)).not.toContain(CANARY);
    h.close();

    const found = sweep(home);
    // Non-empty found sets: a sweep that saw nothing proves nothing.
    expect(found.candidates.length).toBeGreaterThan(0);
    expect(found.evolutionFiles).toContain('archive.db');
    expect(found.blobs).toBeGreaterThan(0);
    expect(found.leaking).toEqual([]);
    expect(JSON.stringify(logCalls)).not.toContain(CANARY);
  });

  it('the sweep detects a planted canary in a candidate, a blob and the db sidecar', () => {
    const evo = join(home, 'learning', 'evolution');
    mkdirSync(join(evo, 'blobs', 'ab'), { recursive: true });
    mkdirSync(join(home, 'learning', 'candidates'), { recursive: true });
    writeFileSync(join(evo, 'blobs', 'ab', 'c'.repeat(62)), CANARY);
    writeFileSync(join(evo, 'archive.db-wal'), `x${CANARY}x`);
    writeFileSync(join(home, 'learning', 'candidates', 'c1.json'), `{"t":"${CANARY}"}`);
    expect(sweep(home).leaking.sort()).toEqual([
      'candidates/c1.json',
      'evolution/archive.db-wal',
      `evolution/blobs/ab/${'c'.repeat(62)}`,
    ]);
  });
});

/** Walk `learning/candidates` (json) and every file under `learning/evolution/` (db, -wal, -shm, blobs). */
function sweep(root: string): {
  candidates: string[];
  evolutionFiles: string[];
  blobs: number;
  leaking: string[];
} {
  const learning = join(root, 'learning');
  const leaking: string[] = [];
  const files = (sub: string): string[] => {
    const base = join(learning, sub);
    return readdirSync(base, { recursive: true, encoding: 'utf8' }).filter((f) => {
      try {
        return statSync(join(base, f)).isFile();
      } catch {
        return false;
      }
    });
  };
  const candidates = files('candidates').filter((f) => f.endsWith('.json'));
  const evolutionFiles = files('evolution');
  for (const f of candidates) {
    if (readFileSync(join(learning, 'candidates', f), 'latin1').includes(CANARY))
      leaking.push(`candidates/${f}`);
  }
  for (const f of evolutionFiles) {
    if (readFileSync(join(learning, 'evolution', f), 'latin1').includes(CANARY))
      leaking.push(`evolution/${f}`);
  }
  return {
    candidates,
    evolutionFiles,
    blobs: evolutionFiles.filter((f) => f.startsWith('blobs/')).length,
    leaking,
  };
}
