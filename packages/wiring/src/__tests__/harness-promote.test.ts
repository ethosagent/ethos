// Plan 05 D3/D4 binding: a variant sent through `createVariantInbox` is promoted and rolled back by
// the REAL `learningPromoteDeps` ports (registry writeDefinitionBytes / evolveExpression, surface
// re-check against the archive), and `createVariantInbox().list` feeds reconcile.

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FsContentStore } from '@ethosagent/cas-fs';
import {
  EVOLUTION_DB_RELATIVE,
  insertRoot,
  planRoot,
  SQLiteEvolutionArchive,
  submitContender,
  VariantBlobs,
  variantIdOf,
} from '@ethosagent/harness-evolution';
import { promote, readCandidate, rollback } from '@ethosagent/learning-inbox';
import { FilePersonalityRegistry, serializeLivingSoul } from '@ethosagent/personalities';
import { FsStorage } from '@ethosagent/storage-fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createLivePersonalityReader, evolutionTextChecks } from '../evolution';
import { createVariantInbox } from '../harness-inbox';
import { learningPromoteDeps, promoteLearningCandidate } from '../learning-pipeline';

let home: string;
let dir: string;
const SOUL = serializeLivingSoul({ core: 'Core.\n', expression: 'Be brief.\n', learningLog: [] });
const SOUL_B = serializeLivingSoul({ core: 'Core.\n', expression: 'Be terse.\n', learningLog: [] });
const TOOLSET = '- read_file\n- terminal\n';
const TOOLSET_B = '- read_file\n';
const NOW = () => '2026-12-01T00:00:00.000Z';

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'ethos-harness-promote-'));
  dir = join(home, 'personalities', 'coder');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'SOUL.md'), SOUL);
  writeFileSync(join(dir, 'toolset.yaml'), TOOLSET);
  writeFileSync(join(dir, 'config.yaml'), 'name: Coder\nmodel: m\n');
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

async function setup() {
  const storage = new FsStorage();
  mkdirSync(join(home, 'learning', 'evolution', 'blobs'), { recursive: true });
  const archive = new SQLiteEvolutionArchive(join(home, EVOLUTION_DB_RELATIVE));
  const blobs = new VariantBlobs(
    new FsContentStore(join(home, 'learning/evolution/blobs'), storage),
  );
  const readLive = createLivePersonalityReader({ storage, dataDir: home });
  const plan = await planRoot({ archive, blobs, readLive }, 'coder');
  await insertRoot({ archive, blobs, now: NOW }, plan, 'coder', null);
  const manifest = await blobs.put({
    'SOUL.md': SOUL_B,
    'toolset.yaml': TOOLSET_B,
    'config.yaml': 'name: Coder\nmodel: m\n',
  });
  const childId = variantIdOf({ personalityId: 'coder', files: manifest });
  archive.insertVariant({
    id: childId,
    personalityId: 'coder',
    parentId: plan.liveId,
    epoch: 0,
    origin: 'mutation',
    manifest,
    op: { kind: 'expression.rewrite', text: 'x', rationale: 'terse' },
    status: 'admitted',
    statusReason: null,
    toolBucket: 0,
    promptBucket: 0,
    staticPromptBytes: 10,
    runId: null,
    generation: null,
    promotionState: 'none',
    candidateId: null,
    createdAt: NOW(),
  });
  archive.recordEvaluation(
    {
      id: 'ec',
      variantId: childId,
      contextHash: 'c',
      split: 'heldout',
      stage: 'heldout',
      suiteVersion: 'v1',
      n: 12,
      meanScore: 0.9,
      passes: 10,
      verifiedShare: 0.8,
      costUsd: 1,
      stoppedBy: 'complete',
      createdAt: NOW(),
    },
    [],
  );
  archive.recordEvaluation(
    {
      id: 'el',
      variantId: plan.liveId,
      contextHash: 'c',
      split: 'heldout',
      stage: 'heldout',
      suiteVersion: 'v1',
      n: 12,
      meanScore: 0.5,
      passes: 6,
      verifiedShare: 0.8,
      costUsd: 1,
      stoppedBy: 'complete',
      createdAt: NOW(),
    },
    [],
  );
  archive.recordHeldoutQuery({
    id: 'q',
    personalityId: 'coder',
    suiteVersion: 'v1',
    variantId: childId,
    liveVariantId: plan.liveId,
    evaluationId: 'ec',
    wins: true,
    reasons: [],
    createdAt: NOW(),
  });

  const inbox = createVariantInbox({ storage, dataDir: home });
  const sent = await submitContender(
    {
      archive,
      blobs,
      readLive,
      inbox,
      checks: { validate: async () => ({ ok: true }) },
      textChecks: evolutionTextChecks,
      heldoutGate: { minDelta: 0.03, minVerifiedShare: 0, maxCostRatio: 1.25 },
      now: NOW,
    },
    childId,
    { contextHash: 'c', suiteVersion: 'v1' },
  );
  if (!sent.ok) throw new Error(sent.reason);
  archive.close();

  const registry = new FilePersonalityRegistry(storage, home);
  await registry.loadFromDirectory(join(home, 'personalities'));
  const ctx = {
    storage,
    dataDir: home,
    personalities: registry,
    expressions: registry,
    // The surface check needs the loader; the real one is exercised by evolution checks tests.
    variantChecks: { validate: async () => ({ ok: true as const }) },
  };
  return { storage, ctx, candidateId: sent.candidateId, childId, rootId: plan.liveId, inbox };
}

describe('createVariantInbox', () => {
  it('submits a variant candidate and lists it with its variant ids', async () => {
    const t = await setup();
    const c = await readCandidate(t.storage, home, t.candidateId);
    expect(c).toMatchObject({
      kind: 'variant',
      op: 'update',
      origin: 'evolution',
      destination: dir,
    });
    expect(c?.evidence.ref).toBe(`evolution:-:${t.childId}`);
    expect(await t.inbox.list('coder')).toEqual([
      expect.objectContaining({
        candidateId: t.candidateId,
        variantId: t.childId,
        status: 'pending_replay',
        baseVariantId: t.rootId,
      }),
    ]);
    expect(await t.inbox.list('other')).toEqual([]);
  });
});

describe('learningPromoteDeps variant ports', () => {
  it('promotes through the real registry writers, then rolls back', async () => {
    const t = await setup();
    const result = await promote(learningPromoteDeps(t.ctx), t.candidateId, { actor: 'cli' });
    expect(result).toMatchObject({ ok: true });
    expect(readFileSync(join(dir, 'toolset.yaml'), 'utf8')).toBe(TOOLSET_B);
    const soul = readFileSync(join(dir, 'SOUL.md'), 'utf8');
    expect(soul).toContain('Be terse.');
    expect(soul).toContain(`evolution ${t.childId}`);

    const back = await rollback(learningPromoteDeps(t.ctx), t.candidateId, { actor: 'cli' });
    expect(back.ok).toBe(true);
    expect(readFileSync(join(dir, 'toolset.yaml'), 'utf8')).toBe(TOOLSET);
    expect(readFileSync(join(dir, 'SOUL.md'), 'utf8')).toContain('Be brief.');
  });

  it('refuses invalid when the archived variant no longer matches the candidate', async () => {
    const t = await setup();
    const path = join(home, 'learning', 'candidates', t.candidateId, 'candidate.json');
    const raw = JSON.parse(readFileSync(path, 'utf8'));
    raw.content = raw.content.replace('read_file\\n', 'read_file\\n- bash\\n');
    writeFileSync(path, JSON.stringify(raw));
    const result = await promote(learningPromoteDeps(t.ctx), t.candidateId, { actor: 'cli' });
    expect(result).toMatchObject({ ok: false });
    expect(readFileSync(join(dir, 'toolset.yaml'), 'utf8')).toBe(TOOLSET);
  });

  it('promoteLearningCandidate refuses a variant (it would bypass the approve override rule)', async () => {
    const t = await setup();
    const result = await promoteLearningCandidate(t.ctx, t.candidateId, { actor: 'cli' });
    expect(result).toMatchObject({ ok: false, code: 'not_promotable' });
    expect(readFileSync(join(dir, 'toolset.yaml'), 'utf8')).toBe(TOOLSET);
    expect((await readCandidate(t.storage, home, t.candidateId))?.status).toBe('pending_replay');
  });
});
