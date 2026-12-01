// Plan 05 Task G1: the whole loop through the REAL wiring, archive, blob store, registry and learning
// inbox, over a scripted mutator and a stub eval suite (no network, no real LLM):
//   init -> run (2 generations, admission, held-out with minVerifiedShare 0) -> send -> human approve
//   -> live files == the variant manifest -> rollback -> live bytes restored exactly -> restore an
//   ancestor -> reconcile states. Negative paths and the secret sweep (G2) follow.
// Nothing here writes a personality file except `inbox.approve` / `inbox.rollback` (the one path).
//
// STUBBED here: the eval suite (`overrides.suite`: a scripted scorer), the mutator (`overrides.mutator`)
// and the isolated loop (`overrides.loopFactory`: an inert `{}` loop). REAL here: the harness wiring, the
// SQLite archive, the blob store, the registry, the learning inbox and the live personality files.
// NOT covered here (so a regression in them will not fail this file): `createVariantLoop`,
// `OverlayStorage` (packages/wiring/src/__tests__/harness-eval-scratch.test.ts and the overlay tests)
// and `JsonlSplitSource` (extensions/harness-evolution/src/__tests__/jsonl-split-source.test.ts).

import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  EVOLUTION_DB_RELATIVE,
  type EvalSuitePort,
  type Mutator,
  SQLiteEvolutionArchive,
  type VariantRow,
} from '@ethosagent/harness-evolution';
import { readCandidate } from '@ethosagent/learning-inbox';
import { FilePersonalityRegistry, serializeLivingSoul } from '@ethosagent/personalities';
import { FsStorage } from '@ethosagent/storage-fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createHarness, type HarnessDeps } from '../harness';
import { createVariantInbox } from '../harness-inbox';
import { createLearningInbox } from '../learning-pipeline';

let home: string;
let dir: string;
let logCalls: unknown[][] = [];
const SOUL = serializeLivingSoul({ core: 'Core.\n', expression: 'Be brief.\n', learningLog: [] });
const TOOLSET = '- read_file\n- terminal\n- web_search\n';
const CONFIG = 'name: Coder\nmodel: m\n';
const HUMAN = { actor: 'cli', decidedBy: 'mitesh' };

beforeEach(() => {
  logCalls = [];
  home = mkdtempSync(join(tmpdir(), 'ethos-evolution-e2e-'));
  dir = join(home, 'personalities', 'coder');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'SOUL.md'), SOUL);
  writeFileSync(join(dir, 'toolset.yaml'), TOOLSET);
  writeFileSync(join(dir, 'config.yaml'), CONFIG);
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

const settings = {
  enabled: true,
  personalities: ['coder'],
  evalMode: 'dry' as const,
  mutatorModel: '',
  maxGenerations: 2,
  childrenPerGeneration: 2,
  smokeTasks: 2,
  maxTrainTasks: 40,
  maxCostUsdPerGeneration: 2,
  maxCostUsdPerRun: 10,
  patience: 5,
  heldout: {
    perRun: 4,
    maxQueriesPerVersion: 20,
    minDelta: 0.03,
    // v0 posture: no verifier, so the win is "unverified" (plan Rollout step 2).
    minVerifiedShare: 0,
    maxCostRatio: 1.25,
  },
};

/** The fewer tools in the toolset shadow, the higher the score: removing `web_search` is a win. */
const toolCount = (content: string | null): number =>
  (content ?? '').split('\n').filter((l) => l.startsWith('- ')).length;
const HELDOUT = Array.from({ length: 10 }, (_, i) => `h${i}`);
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
      : HELDOUT.map((id) => ({ id, split: 'heldout' as const, prompt: 'hp' }));
  },
  async run(input) {
    const toolset = input.variant.shadows.find((s) => s.path.endsWith('/toolset.yaml'));
    const score = 0.4 + 0.2 * (3 - toolCount(toolset?.content ?? TOOLSET));
    const ids = input.taskIds ?? (input.split === 'train' ? ['t1', 't2'] : HELDOUT);
    return {
      suite: input.suite,
      split: input.split,
      scores: ids.map((taskId) => ({
        taskId,
        score,
        passed: score >= 0.6,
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

/** Scripted LLM: removes one more tool from the parent it is shown, alternating the preferred one. */
function scriptedMutator(): Mutator {
  let n = 0;
  return {
    propose: async (input) => {
      const prefer = n++ % 2 === 0 ? ['web_search', 'terminal'] : ['terminal', 'web_search'];
      const tool = prefer.find((t) => input.toolset.includes(t));
      return tool
        ? { kind: 'toolset.remove', tools: [tool], rationale: 'fewer tools, fewer wrong turns' }
        : null;
    },
  };
}

async function build(over: Partial<HarnessDeps> = {}) {
  const storage = new FsStorage();
  const registry = new FilePersonalityRegistry(storage, home);
  await registry.loadFromDirectory(join(home, 'personalities'));
  const inbox = createLearningInbox({
    storage,
    dataDir: home,
    personalities: registry,
    expressions: registry,
    defaultPersonalityId: 'coder',
  });
  const harness = createHarness({
    settings,
    wiringConfig: { model: 'm' } as never,
    storage,
    dataDir: home,
    workingDir: home,
    log: {
      info: (...a: unknown[]) => logCalls.push(a),
      warn: (...a: unknown[]) => logCalls.push(a),
      error: (...a: unknown[]) => logCalls.push(a),
    } as never,
    personalityKind: async (id) => (id === 'coder' ? 'user' : null),
    createLLM: async () => {
      throw new Error('scripted mutator only');
    },
    inbox: createVariantInbox({ storage, dataDir: home }),
    overrides: {
      suite: () => suite,
      mutator: scriptedMutator(),
      loopFactory: async () => ({
        loop: {} as never,
        runOptions: { dryRun: true, temperature: 0 },
        dispose: async () => {},
      }),
    },
    ...over,
  });
  return { storage, harness, inbox };
}

const read = (rel: string): string | null => {
  try {
    return readFileSync(join(dir, rel), 'utf8');
  } catch {
    return null;
  }
};
/** Hash of a recursive listing of the whole personality dir: any added, removed or changed file shows. */
const live = (): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const rel of readdirSync(dir, { recursive: true, encoding: 'utf8' }).sort()) {
    try {
      out[rel] = createHash('sha256')
        .update(readFileSync(join(dir, rel)))
        .digest('hex');
    } catch {
      out[rel] = 'dir'; // a directory entry
    }
  }
  return out;
};

const SECRET = /sk-[A-Za-z0-9_-]{16,}|AKIA[0-9A-Z]{16}/;
/** Every file under learning/evolution/ (archive.db, -wal, -shm, blobs) as latin1 text, plus log calls. */
function sweepCorpus(): Map<string, string> {
  const root = join(home, 'learning', 'evolution');
  const out = new Map<string, string>();
  for (const rel of readdirSync(root, { recursive: true, encoding: 'utf8' })) {
    try {
      out.set(rel, readFileSync(join(root, rel)).toString('latin1'));
    } catch {
      // a directory
    }
  }
  out.set('<log calls>', JSON.stringify(logCalls));
  return out;
}
const leaks = (corpus: Map<string, string>): string[] =>
  [...corpus].filter(([, t]) => SECRET.test(t)).map(([f]) => f);
/** `ApproveResult.code` when the live files no longer match what the variant was proposed against. */
const LIVE_EDIT_CODE = 'stale';
const REQ = { tasksPath: 'tasks.jsonl', expectedPath: 'expected.jsonl' };

/** Every admitted variant of the archive the harness just wrote, with its blobs loaded. */
function archived(): VariantRow[] {
  const a = new SQLiteEvolutionArchive(join(home, EVOLUTION_DB_RELATIVE));
  try {
    return a.variants('coder');
  } finally {
    a.close();
  }
}
function blob(hash: string): string {
  return readFileSync(
    join(home, 'learning', 'evolution', 'blobs', hash.slice(0, 2), hash.slice(2)),
    'utf8',
  );
}

/** Held-out winners of a run (the precondition of `send`), best first. */
const winnersOf = (run: { contenders: Array<{ wins: boolean; variantId: string }> }): string[] =>
  run.contenders.filter((c) => c.wins).map((c) => c.variantId);

describe('G1 full loop', () => {
  it('init -> run -> send -> approve -> live == manifest -> rollback -> restore ancestor -> reconcile', async () => {
    const { harness: h, inbox } = await build();
    const original = live();

    // init: the live personality is the root; nothing is written to it.
    const init = await h.init('coder');
    expect(init.created).toBe(true);
    expect(live()).toEqual(original);

    // run: two generations, admission and a held-out pass; never submits, never touches live files.
    const run = await h.run('coder', { ...REQ, seed: 7 });
    expect(new Set(run.generations.map((g) => g.n)).size).toBe(2);
    expect(run.generations.some((g) => g.outcome === 'admitted')).toBe(true);
    expect(live()).toEqual(original);
    expect((await h.tree('coder')).nodes.length).toBeGreaterThan(2);
    expect(run.contenders.some((c) => c.wins)).toBe(true);
    expect(run.contenders.every((c) => c.notes.some((n) => /unverified/i.test(n)))).toBe(true);

    // send: a held-out winner becomes a PENDING variant candidate; live still unchanged.
    expect(winnersOf(run).length).toBeGreaterThanOrEqual(2); // two lineages to promote and restore over
    const [first] = winnersOf(run);
    expect(first).toBeDefined();
    const win = archived().find((v) => v.id === first) as VariantRow;
    const sent = await h.send(win.id, REQ);
    expect(live()).toEqual(original);
    const pending = await readCandidate(new FsStorage(), home, sent.candidateId);
    expect(pending).toMatchObject({
      kind: 'variant',
      status: 'pending_replay',
      origin: 'evolution',
    });

    // approve without a reason refuses (the override rule) and writes nothing.
    const refused = await inbox.approve(sent.candidateId, HUMAN);
    expect(refused).toMatchObject({ ok: false, code: 'override_required' });
    expect(live()).toEqual(original);

    // human approve: live files change exactly as the variant manifest says.
    const approved = await inbox.approve(sent.candidateId, {
      ...HUMAN,
      override: { reason: 'held-out win recorded by ethos harness' },
    });
    expect(approved.ok).toBe(true);
    for (const [rel, hash] of Object.entries(win.manifest)) {
      if (rel === 'SOUL.md') continue; // checked below: Living Soul rewrites only the Expression
      expect(read(rel)).toBe(typeof hash === 'string' ? blob(hash) : null);
    }
    expect(read('toolset.yaml')).not.toContain('web_search');
    expect(read('config.yaml')).toBe(CONFIG);
    expect(read('SOUL.md')).toBe(SOUL); // a toolset variant leaves SOUL.md byte-identical
    const overview = await h.overview('coder');
    expect(overview.liveVariantId).toBe(win.id);
    expect((await h.detail(win.id)).variant.promotionState).toBe('promoted');

    // rollback: the live bytes come back exactly.
    const rolled = await inbox.rollback(sent.candidateId, { ...HUMAN, reason: 'e2e rollback' });
    expect(rolled.ok).toBe(true);
    expect(live()).toEqual(original);
    expect((await h.detail(win.id)).variant.promotionState).toBe('rolled_back');
    expect((await h.overview('coder')).liveVariantId).toBe(init.rootId);

    // restore an ancestor: promote a second winner, then restore the root over it.
    const second = winnersOf(run).find((id) => id !== win.id) as string;
    const s2 = await h.send(second, REQ);
    const promoted2 = await inbox.approve(s2.candidateId, {
      ...HUMAN,
      override: { reason: 'second' },
    });
    expect(promoted2.ok).toBe(true);
    expect(read('toolset.yaml')).not.toBe(TOOLSET);
    expect((await h.overview('coder')).liveVariantId).toBe(second);
    const restore = await h.restore('coder', init.rootId);
    expect(restore.approve).toContain(`--override "restore ancestor ${init.rootId}"`);
    const restored = await inbox.approve(restore.candidateId, {
      ...HUMAN,
      override: { reason: `restore ancestor ${init.rootId}` },
    });
    expect(restored.ok).toBe(true);
    expect(live()).toEqual(original); // the whole dir, not three files
    const states = Object.fromEntries(
      (await h.lineage('coder')).nodes.map((n) => [n.id, n.promotionState]),
    );
    expect(states[win.id]).toBe('rolled_back');
    expect((await h.overview('coder')).liveVariantId).toBe(init.rootId);
    h.close();
  });

  it('G2 secret sweep: every file under learning/evolution/ and every log call hold no key-shaped string', async () => {
    const { harness: h } = await build();
    await h.init('coder');
    await h.run('coder', REQ);
    h.close();
    const corpus = sweepCorpus();
    const names = [...corpus.keys()];
    // Non-empty found sets: the sweep must actually have seen the db and blobs.
    expect(names).toContain('archive.db');
    expect(
      names.filter((f) => f.startsWith('blobs/') && f.split('/').length === 3).length,
    ).toBeGreaterThan(0);
    expect((corpus.get('archive.db') ?? '').length).toBeGreaterThan(0);
    expect(leaks(corpus)).toEqual([]);
  });

  it('the sweep detects a planted secret in a blob, the db directory and a log call', async () => {
    const { harness: h } = await build();
    await h.init('coder');
    h.close();
    const fake = `sk-${'a1B2c3D4'.repeat(3)}`;
    writeFileSync(join(home, 'learning', 'evolution', 'archive.db-wal'), `junk ${fake} junk`);
    logCalls.push(['leaky', { key: fake }]);
    expect(leaks(sweepCorpus()).sort()).toEqual(['<log calls>', 'archive.db-wal']);
  });
});

describe('G1 negative paths', () => {
  it('send refuses a variant with no recorded held-out win and writes nothing', async () => {
    const { harness: h } = await build();
    const init = await h.init('coder');
    await expect(h.send(init.rootId, REQ)).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    expect(readdirSync(join(home, 'learning')).includes('candidates')).toBe(false);
    h.close();
  });

  it('a live edit after send makes approve refuse and leaves the human edit alone', async () => {
    const { harness: h, inbox } = await build();
    await h.init('coder');
    const [id] = winnersOf(await h.run('coder', REQ));
    const sent = await h.send(id as string, REQ);
    writeFileSync(join(dir, 'toolset.yaml'), '- read_file\n- terminal\n- web_search\n- extra\n');
    const edited = live();
    const r = await inbox.approve(sent.candidateId, { ...HUMAN, override: { reason: 'try' } });
    expect(r).toMatchObject({ ok: false, code: LIVE_EDIT_CODE });
    expect(live()).toEqual(edited);
    h.close();
  });

  it('with evolution off every method refuses, including init, run, send and restore', async () => {
    const { harness: h } = await build({ settings: { ...settings, enabled: false } });
    await expect(h.init('coder')).rejects.toMatchObject({ code: 'CONFIG_INVALID' });
    await expect(h.run('coder', REQ)).rejects.toMatchObject({ code: 'CONFIG_INVALID' });
    await expect(h.send('abcdef12', REQ)).rejects.toMatchObject({ code: 'CONFIG_INVALID' });
    await expect(h.restore('coder', 'abcdef12')).rejects.toMatchObject({ code: 'CONFIG_INVALID' });
    expect(readdirSync(home).includes('learning')).toBe(false);
    h.close();
  });
});
