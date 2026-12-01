// Plan 05 Task D4: send, restore and reconcile over a fake inbox port.

import { serializeLivingSoul } from '@ethosagent/personalities';
import type { ContentStore } from '@ethosagent/types';
import { afterEach, describe, expect, it } from 'vitest';
import { VariantBlobs } from '../blobs';
import type { LivePersonality } from '../generation';
import { sha256Hex, variantIdOf } from '../manifest';
import {
  type InboxStatus,
  type InboxVariantView,
  type PromotionDeps,
  reconcilePromotions,
  submitContender,
  submitRestore,
  type VariantInboxPort,
  type VariantSubmission,
} from '../promotion';
import { insertRoot, planRoot } from '../root';
import { PENDING_EVALUATION, SQLiteEvolutionArchive } from '../store';
import type { VariantRow } from '../types';

const PID = 'sage';
const SOUL = serializeLivingSoul({ core: 'Core.\n', expression: 'Be brief.\n', learningLog: [] });
const SOUL_B = serializeLivingSoul({ core: 'Core.\n', expression: 'Be terse.\n', learningLog: [] });
const ROOT_FILES: Record<string, string | null> = {
  'SOUL.md': SOUL,
  'toolset.yaml': '- read_file\n- web_search\n',
  'config.yaml': 'name: Sage\n',
};
const CTX = 'ctx-1';
const CURRENT = { contextHash: CTX, suiteVersion: 'v1' };
const NOW = () => '2026-12-01T00:00:00.000Z';

class MemoryStore implements ContentStore {
  readonly blobs = new Map<string, string>();
  async put(c: string) {
    const h = sha256Hex(c);
    this.blobs.set(h, c);
    return h;
  }
  async get(h: string) {
    return this.blobs.get(h) ?? null;
  }
  async has(h: string) {
    return this.blobs.has(h);
  }
  hash(c: string) {
    return sha256Hex(c);
  }
}

class FakeInbox implements VariantInboxPort {
  submitted: VariantSubmission[] = [];
  views: InboxVariantView[] = [];
  async submit(s: VariantSubmission) {
    this.submitted.push(s);
    return { candidateId: `c-${this.submitted.length}` };
  }
  async list() {
    return this.views;
  }
}

const open: SQLiteEvolutionArchive[] = [];
afterEach(() => {
  for (const a of open.splice(0)) a.close();
});

async function setup(liveFiles: Record<string, string | null> = ROOT_FILES) {
  const archive = new SQLiteEvolutionArchive(':memory:');
  open.push(archive);
  const blobs = new VariantBlobs(new MemoryStore());
  let live: LivePersonality = {
    dir: '/ethos/personalities/sage',
    files: liveFiles,
    hasSkillsDir: false,
  };
  const inbox = new FakeInbox();
  const deps: PromotionDeps = {
    archive,
    blobs,
    readLive: async () => live,
    inbox,
    checks: { validate: async () => ({ ok: true }) },
    textChecks: { secrets: () => false, injection: () => false },
    heldoutGate: { minDelta: 0.03, minVerifiedShare: 0, maxCostRatio: 1.25 },
    now: NOW,
  };
  const rootPlan = await planRoot(deps, PID);
  await insertRoot({ archive, blobs, now: NOW }, rootPlan, PID, null);
  archive.setLive(PID, rootPlan.liveId, NOW());
  archive.startRun({
    id: 'run-1',
    personalityId: PID,
    epochRootId: rootPlan.liveId,
    contextHash: CTX,
    seed: 1,
    configJson: '{}',
    startedAt: NOW(),
  });

  async function child(
    files: Record<string, string | null>,
    over: Partial<VariantRow> = {},
  ): Promise<VariantRow> {
    const manifest = await blobs.put(files);
    const id = variantIdOf({ personalityId: PID, files: manifest });
    const row: VariantRow = {
      id,
      personalityId: PID,
      parentId: rootPlan.liveId,
      epoch: 0,
      origin: 'mutation',
      manifest,
      op: { kind: 'expression.rewrite', text: 'x', rationale: 'because' },
      status: 'admitted',
      statusReason: null,
      toolBucket: 0,
      promptBucket: 0,
      staticPromptBytes: 10,
      runId: 'run-1',
      generation: null,
      promotionState: 'none',
      candidateId: null,
      createdAt: NOW(),
      ...over,
    };
    archive.insertVariant(row);
    return row;
  }

  function recordWin(
    variantId: string,
    liveId: string,
    ctx = CTX,
    suiteVersion = 'v1',
    over: { verifiedShare?: number; liveMean?: number; at?: string } = {},
  ): void {
    const at = over.at ?? NOW();
    const ev = (vid: string, id: string, mean: number) =>
      archive.recordEvaluation(
        {
          id,
          variantId: vid,
          contextHash: ctx,
          split: 'heldout',
          stage: 'heldout',
          suiteVersion,
          n: 12,
          meanScore: mean,
          passes: 9,
          verifiedShare: over.verifiedShare ?? 0.8,
          costUsd: 0.9,
          stoppedBy: 'complete',
          createdAt: at,
        },
        [],
      );
    const tag = `${ctx}-${suiteVersion}-${variantId.slice(0, 6)}-${at}`;
    ev(variantId, `ec-${tag}`, 0.8);
    ev(liveId, `el-${tag}`, over.liveMean ?? 0.7);
    archive.recordHeldoutQuery({
      id: `q-${tag}`,
      personalityId: PID,
      suiteVersion,
      variantId,
      liveVariantId: liveId,
      evaluationId: `ec-${tag}`,
      wins: true,
      reasons: [],
      createdAt: at,
    });
  }
  return {
    archive,
    deps,
    inbox,
    rootId: rootPlan.liveId,
    child,
    recordWin,
    setLive(files: Record<string, string | null>) {
      live = { ...live, files };
    },
  };
}

describe('send (submitContender)', () => {
  it('send requires a recorded held-out win', async () => {
    const t = await setup();
    const c = await t.child({ ...ROOT_FILES, 'SOUL.md': SOUL_B });
    const refused = await submitContender(t.deps, c.id, CURRENT);
    expect(refused).toMatchObject({ ok: false, code: 'no_heldout_win' });
    expect(t.inbox.submitted).toEqual([]);

    t.recordWin(c.id, t.rootId);
    const sent = await submitContender(t.deps, c.id, CURRENT);
    expect(sent).toMatchObject({ ok: true, candidateId: 'c-1' });
    const s = t.inbox.submitted[0];
    expect(s?.evidenceRef).toBe(`evolution:run-1:${c.id}`);
    expect(s?.destination).toBe('/ethos/personalities/sage');
    expect(s?.files).toEqual([
      { rel: 'SOUL.md', action: 'write', content: SOUL_B, baseHash: sha256Hex(SOUL) },
    ]);
    expect(s?.heldout).toMatchObject({ contender: 0.8, live: 0.7, n: 12 });
    expect(s?.baseVariantId).toBe(t.rootId);
    expect(t.archive.getVariant(c.id)).toMatchObject({
      promotionState: 'pending',
      candidateId: 'c-1',
    });
  });

  it('the digest says "unverified held-out" when the win carried that note', async () => {
    const t = await setup();
    const c = await t.child({ ...ROOT_FILES, 'SOUL.md': SOUL_B });
    t.recordWin(c.id, t.rootId, CTX, 'v1', { verifiedShare: 0 });
    await submitContender(t.deps, c.id, CURRENT);
    expect(t.inbox.submitted[0]?.digest).toContain('unverified held-out');
    const d = await setup();
    const c2 = await d.child({ ...ROOT_FILES, 'SOUL.md': SOUL_B });
    d.recordWin(c2.id, d.rootId);
    await submitContender(d.deps, c2.id, CURRENT);
    expect(d.inbox.submitted[0]?.digest).not.toContain('unverified');
  });

  it('send refuses a win from another contextHash', async () => {
    const t = await setup();
    const c = await t.child({ ...ROOT_FILES, 'SOUL.md': SOUL_B });
    t.recordWin(c.id, t.rootId, 'ctx-other');
    expect(await submitContender(t.deps, c.id, CURRENT)).toMatchObject({
      ok: false,
      code: 'no_heldout_win',
    });
    expect(t.inbox.submitted).toEqual([]);
  });

  it('send refuses a win from another suite version', async () => {
    const t = await setup();
    const c = await t.child({ ...ROOT_FILES, 'SOUL.md': SOUL_B });
    t.recordWin(c.id, t.rootId, CTX, 'v0');
    expect(await submitContender(t.deps, c.id, CURRENT)).toMatchObject({
      ok: false,
      code: 'no_heldout_win',
    });
  });

  it('send re-judges with the CURRENT gate: tightening minVerifiedShare after a win refuses', async () => {
    const t = await setup();
    const c = await t.child({ ...ROOT_FILES, 'SOUL.md': SOUL_B });
    t.recordWin(c.id, t.rootId, CTX, 'v1', { verifiedShare: 0 });
    const strict = { ...t.deps, heldoutGate: { ...t.deps.heldoutGate, minVerifiedShare: 0.7 } };
    const r = await submitContender(strict, c.id, CURRENT);
    expect(r).toMatchObject({ ok: false, code: 'no_heldout_win' });
    expect(r.ok ? '' : r.reason).toContain(
      "set evolution.heldout.minVerifiedShare: 0 to allow unverified promotions (digest will say 'unverified held-out')",
    );
    expect(t.inbox.submitted).toEqual([]);
  });

  it('a later losing query overrides an earlier win', async () => {
    const t = await setup();
    const c = await t.child({ ...ROOT_FILES, 'SOUL.md': SOUL_B });
    t.recordWin(c.id, t.rootId);
    t.recordWin(c.id, t.rootId, CTX, 'v1', { at: '2026-12-02T00:00:00.000Z', liveMean: 0.95 });
    expect(await submitContender(t.deps, c.id, CURRENT)).toMatchObject({
      ok: false,
      code: 'no_heldout_win',
    });
  });

  it('a pending or incomplete query is not a result', async () => {
    const t = await setup();
    const c = await t.child({ ...ROOT_FILES, 'SOUL.md': SOUL_B });
    t.recordWin(c.id, t.rootId);
    t.archive.recordHeldoutQuery({
      id: 'q-pending',
      personalityId: PID,
      suiteVersion: 'v1',
      variantId: c.id,
      liveVariantId: t.rootId,
      evaluationId: PENDING_EVALUATION,
      wins: false,
      reasons: ['started'],
      createdAt: '2026-12-03T00:00:00.000Z',
    });
    expect((await submitContender(t.deps, c.id, CURRENT)).ok).toBe(true);
  });

  it('refuses when live drifted since the win, and when already sent', async () => {
    const t = await setup();
    const c = await t.child({ ...ROOT_FILES, 'SOUL.md': SOUL_B });
    t.recordWin(c.id, t.rootId);
    t.setLive({ ...ROOT_FILES, 'config.yaml': 'name: Sage\nmodel: other\n' });
    expect(await submitContender(t.deps, c.id, CURRENT)).toMatchObject({
      ok: false,
      code: 'live_drifted',
    });
    t.setLive(ROOT_FILES);
    expect((await submitContender(t.deps, c.id, CURRENT)).ok).toBe(true);
    expect(await submitContender(t.deps, c.id, CURRENT)).toMatchObject({
      ok: false,
      code: 'already_sent',
    });
  });
});

describe('restore (submitRestore)', () => {
  it('restore of any root/admitted ancestor submits a candidate with evidence.ref restore:<id>', async () => {
    const t = await setup();
    const c = await t.child({ ...ROOT_FILES, 'SOUL.md': SOUL_B });
    // The child was promoted: live now equals the child.
    t.archive.setLive(PID, c.id, NOW());
    t.setLive({ ...ROOT_FILES, 'SOUL.md': SOUL_B });

    const r = await submitRestore(t.deps, t.rootId);
    expect(r).toMatchObject({ ok: true, candidateId: 'c-1' });
    const s = t.inbox.submitted[0];
    expect(s?.evidenceRef).toBe(`restore:${t.rootId}`);
    expect(s?.heldout).toBeNull();
    expect(s?.digest).toContain(`restore ancestor ${t.rootId}`);
    expect(s?.files).toEqual([
      { rel: 'SOUL.md', action: 'write', content: SOUL, baseHash: sha256Hex(SOUL_B) },
    ]);
    expect(s?.baseVariantId).toBe(c.id);
    expect(t.archive.getVariant(t.rootId)?.promotionState).toBe('pending');
  });

  it('refuses a variant that is already live, and a rejected one', async () => {
    const t = await setup();
    expect(await submitRestore(t.deps, t.rootId)).toMatchObject({
      ok: false,
      code: 'already_live',
    });
    const bad = await t.child({ ...ROOT_FILES, 'SOUL.md': SOUL_B }, { status: 'rejected' });
    expect(await submitRestore(t.deps, bad.id)).toMatchObject({ ok: false, code: 'not_eligible' });
  });

  it('restore refuses an admitted sibling that is not on the live lineage and never promoted', async () => {
    const t = await setup();
    const sibling = await t.child({ ...ROOT_FILES, 'SOUL.md': SOUL_B });
    expect(await submitRestore(t.deps, sibling.id)).toMatchObject({
      ok: false,
      code: 'not_eligible',
    });
    expect(t.inbox.submitted).toEqual([]);
  });

  it('restore accepts an ancestor on the live lineage and a previously rolled_back variant', async () => {
    const t = await setup();
    const mid = await t.child({ ...ROOT_FILES, 'SOUL.md': SOUL_B });
    const tip = await t.child(
      { ...ROOT_FILES, 'SOUL.md': SOUL_B, 'config.yaml': 'name: Sage2\n' },
      { parentId: mid.id },
    );
    t.archive.setLive(PID, tip.id, NOW());
    t.setLive({ ...ROOT_FILES, 'SOUL.md': SOUL_B, 'config.yaml': 'name: Sage2\n' });
    expect(await submitRestore(t.deps, mid.id)).toMatchObject({ ok: true });

    const t2 = await setup();
    const old = await t2.child(
      { ...ROOT_FILES, 'SOUL.md': SOUL_B },
      { promotionState: 'rolled_back' },
    );
    expect(await submitRestore(t2.deps, old.id)).toMatchObject({ ok: true });
  });

  it('restore refuses when the variant already has a pending candidate', async () => {
    const t = await setup();
    const c = await t.child(
      { ...ROOT_FILES, 'SOUL.md': SOUL_B },
      { promotionState: 'pending', candidateId: 'c-x' },
    );
    expect(await submitRestore(t.deps, c.id)).toMatchObject({ ok: false, code: 'already_sent' });
  });

  it("restore of a variant whose files fail today's surface check refuses", async () => {
    const t = await setup();
    // An old variant with a toolset that is not a subset of the live epoch root's universe.
    const wide = await t.child(
      { ...ROOT_FILES, 'toolset.yaml': '- read_file\n- web_search\n- terminal\n' },
      { epoch: 0, promotionState: 'rolled_back' },
    );
    const r = await submitRestore(t.deps, wide.id);
    expect(r).toMatchObject({ ok: false, code: 'surface' });
    expect(t.inbox.submitted).toEqual([]);
  });

  it('refuses when the loader check fails', async () => {
    const t = await setup();
    const c = await t.child(
      { ...ROOT_FILES, 'SOUL.md': SOUL_B },
      { promotionState: 'rolled_back' },
    );
    t.deps.checks = { validate: async () => ({ ok: false, code: 'loader', detail: 'broken' }) };
    expect(await submitRestore(t.deps, c.id)).toMatchObject({ ok: false, code: 'surface' });
  });
});

describe('reconcilePromotions', () => {
  const view = (
    candidateId: string,
    variantId: string,
    status: InboxStatus,
    baseVariantId: string | null,
    updatedAt: string,
  ): InboxVariantView => ({ candidateId, variantId, status, baseVariantId, updatedAt });

  it('reconcile maps promoted→live pointer, rolled_back→previous live, stale→stale', async () => {
    const t = await setup();
    const a = await t.child({ ...ROOT_FILES, 'SOUL.md': SOUL_B });
    const b = await t.child({ ...ROOT_FILES, 'config.yaml': 'name: Sage2\n' });
    const c = await t.child({ ...ROOT_FILES, 'config.yaml': 'name: Sage3\n' });
    const d = await t.child({ ...ROOT_FILES, 'config.yaml': 'name: Sage4\n' });

    t.inbox.views = [
      view('c1', a.id, 'promoted', t.rootId, '2026-12-01T01:00:00.000Z'),
      view('c2', b.id, 'pending_review', t.rootId, '2026-12-01T02:00:00.000Z'),
      view('c3', c.id, 'stale', t.rootId, '2026-12-01T03:00:00.000Z'),
      view('c4', d.id, 'rejected', t.rootId, '2026-12-01T04:00:00.000Z'),
    ];
    await reconcilePromotions(t.deps);
    expect(t.archive.live(PID)).toBe(a.id);
    expect(t.archive.getVariant(a.id)).toMatchObject({
      promotionState: 'promoted',
      candidateId: 'c1',
    });
    expect(t.archive.getVariant(b.id)?.promotionState).toBe('pending');
    expect(t.archive.getVariant(c.id)?.promotionState).toBe('stale');
    expect(t.archive.getVariant(d.id)?.promotionState).toBe('rejected');

    t.inbox.views = [
      view('c1', a.id, 'rolled_back', t.rootId, '2026-12-01T05:00:00.000Z'),
      ...t.inbox.views.slice(1),
    ];
    await reconcilePromotions(t.deps);
    expect(t.archive.live(PID)).toBe(t.rootId);
    expect(t.archive.getVariant(a.id)?.promotionState).toBe('rolled_back');
  });

  it('two passes over a send plus a later stale restore candidate write nothing the second time', async () => {
    const t = await setup();
    const a = await t.child({ ...ROOT_FILES, 'SOUL.md': SOUL_B });
    t.inbox.views = [
      view('c1', a.id, 'promoted', t.rootId, '2026-12-01T01:00:00.000Z'),
      view('c2', a.id, 'stale', t.rootId, '2026-12-01T02:00:00.000Z'),
    ];
    await reconcilePromotions(t.deps);
    expect(t.archive.getVariant(a.id)).toMatchObject({
      promotionState: 'promoted',
      candidateId: 'c1',
    });
    const writes: string[] = [];
    const setState = t.archive.setPromotionState.bind(t.archive);
    const setLive = t.archive.setLive.bind(t.archive);
    t.archive.setPromotionState = (...args) => {
      writes.push('state');
      return setState(...args);
    };
    t.archive.setLive = (...args) => {
      writes.push('live');
      return setLive(...args);
    };
    await reconcilePromotions(t.deps);
    expect(writes).toEqual([]);
  });

  it('ignores candidates whose variant is not in the archive, and is idempotent', async () => {
    const t = await setup();
    t.inbox.views = [view('c9', 'nope', 'promoted', null, NOW())];
    await reconcilePromotions(t.deps);
    await reconcilePromotions(t.deps);
    expect(t.archive.live(PID)).toBe(t.rootId);
  });
});
