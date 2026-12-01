import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { EvalSuitePort } from '@ethosagent/harness-evolution';
import { serializeLivingSoul } from '@ethosagent/personalities';
import { FsStorage } from '@ethosagent/storage-fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createHarness, type HarnessDeps } from '../harness';

// Plan 05 Tasks F1/F2: the read methods behind `ethos harness metrics` and `evolution.*`.

let home: string;
let dir: string;
const SOUL = serializeLivingSoul({ core: 'Core.\n', expression: 'Be brief.\n', learningLog: [] });

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'ethos-harness-'));
  dir = join(home, 'personalities', 'coder');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'SOUL.md'), SOUL);
  writeFileSync(join(dir, 'toolset.yaml'), '- read_file\n- terminal\n');
  writeFileSync(join(dir, 'config.yaml'), 'name: Coder\nmodel: m\n');
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

const settings = {
  enabled: true,
  personalities: ['coder'],
  evalMode: 'dry' as const,
  mutatorModel: '',
  maxGenerations: 2,
  childrenPerGeneration: 2,
  smokeTasks: 5,
  maxTrainTasks: 40,
  maxCostUsdPerGeneration: 2,
  maxCostUsdPerRun: 10,
  patience: 3,
  heldout: {
    perRun: 2,
    maxQueriesPerVersion: 20,
    minDelta: 0.03,
    minVerifiedShare: 0.7,
    maxCostRatio: 1.25,
  },
};

const suite: EvalSuitePort = {
  async resolve(personalityId) {
    return { suiteId: 's', version: 'v1', personalityId };
  },
  async tasks(_s, split) {
    return split === 'train'
      ? [
          { id: 't1', split: 'train', prompt: 'p1' },
          { id: 't2', split: 'train', prompt: 'p2' },
        ]
      : [{ id: 'h1', split: 'heldout', prompt: 'hp' }];
  },
  async run(input) {
    const better = input.variant.shadows.some((s) => (s.content ?? '').includes('Wow'));
    const ids = input.taskIds ?? (input.split === 'train' ? ['t1', 't2'] : ['h1']);
    return {
      suite: input.suite,
      split: input.split,
      scores: ids.map((taskId) => ({
        taskId,
        score: better ? 1 : 0.4,
        passed: better,
        method: 'contains',
        verified: false,
        feedback: input.split === 'train' ? 'fb' : null,
        response: 'r',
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

function deps(over: Partial<HarnessDeps> = {}): HarnessDeps {
  const reconciled: string[] = [];
  const d: HarnessDeps = {
    settings,
    wiringConfig: {} as never,
    storage: new FsStorage(),
    dataDir: home,
    workingDir: home,
    log: { info() {}, warn() {}, error() {} } as never,
    personalityKind: async (id) =>
      id === 'coder' ? 'user' : id === 'researcher' ? 'builtin' : null,
    createLLM: async () => {
      throw new Error('LLM not used with overrides');
    },
    reconcilePromotions: async () => void reconciled.push('x'),
    overrides: {
      suite: () => suite,
      mutator: {
        propose: async () => ({ kind: 'expression.rewrite', text: 'Wow great.\n', rationale: 'r' }),
      },
      loopFactory: async () => ({
        loop: {} as never,
        runOptions: { dryRun: true, temperature: 0 },
        dispose: async () => {},
      }),
      checks: { validate: async () => ({ ok: true }) },
    },
    ...over,
  };
  (d as HarnessDeps & { reconciled: string[] }).reconciled = reconciled;
  return d;
}

describe('createHarness web reads (metrics, overview, lineage, detail)', () => {
  const req = { tasksPath: 'u', expectedPath: 'u', generations: 1 };

  it('lineage adds children and the op rationale; detail adds evaluations and cost', async () => {
    const h = createHarness(deps());
    const run = await h.climb('coder', req);
    const childId = run.generations[0]?.childId ?? '';
    const { nodes } = await h.lineage('coder');
    const root = nodes.find((n) => n.status === 'root');
    const kid = nodes.find((n) => n.id === childId);
    expect(root?.children).toEqual([childId]);
    expect(kid).toMatchObject({ opRationale: 'r', alphaHeldout: 1, children: [] });

    const d = await h.detail(childId.slice(0, 10));
    expect(d.variant.id).toBe(childId);
    expect(d.latestTrain?.meanScore).toBe(1);
    expect(d.costUsd).toBeGreaterThan(0);
    expect(d.admittedFor).toBe('better');
    h.close();
  });

  it('overview reports the live pointer, the runs and the quota ceiling', async () => {
    const h = createHarness(deps());
    await h.climb('coder', req);
    const o = await h.overview('coder');
    expect(o.runs).toHaveLength(1);
    expect(o.quota).toEqual({ used: 1, max: 20 });
    h.close();
  });

  it('metrics bundles the pure functions over the archive', async () => {
    const h = createHarness(deps());
    await h.climb('coder', req);
    const m = await h.metrics('coder');
    expect(m.admission).toMatchObject({ admitted: 1, evaluated: 1, rate: 1 });
    expect(m.costPerGeneration.points).toHaveLength(1);
    expect(m.rollback.rate).toBeNull();
    h.close();
  });

  it('every read goes through the gate once: disabled, built-in and unknown refuse', async () => {
    const off = createHarness(deps({ settings: { ...settings, enabled: false } }));
    for (const f of [off.metrics, off.overview, off.lineage]) {
      await expect(f('coder')).rejects.toMatchObject({ code: 'CONFIG_INVALID' });
    }
    await expect(off.detail('abcdefgh')).rejects.toMatchObject({ code: 'CONFIG_INVALID' });
    off.close();
    const on = createHarness(deps({ settings: { ...settings, personalities: ['researcher'] } }));
    await expect(on.metrics('researcher')).rejects.toMatchObject({ code: 'PERSONALITY_READ_ONLY' });
    await expect(on.metrics('ghost')).rejects.toMatchObject({ code: 'PERSONALITY_NOT_FOUND' });
    on.close();
  });

  it('an unknown variant carries a refusal detail the web layer maps to 404', async () => {
    const h = createHarness(deps());
    await h.init('coder');
    await expect(h.detail('zzzzzzzz')).rejects.toMatchObject({
      details: { refusal: 'variant_not_found' },
    });
    h.close();
  });
});
