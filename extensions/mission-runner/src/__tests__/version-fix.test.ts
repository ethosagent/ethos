// Plan C2: a failed verify item becomes fix items, one per failing check, placed before it, and the verify item
// goes back to `adopted`; at most `VERSION_FIX_ROUNDS` rounds, then `version_verify_failed`. A failure D1
// classifies as an Ethos bug or the environment keeps D1's park or block. Enforcers: `fixVerifyFailure`
// (act/version-fix.ts), `retryFailedItems` / `verifyFailed` (act/retry-failed.ts), `BlockedTracker`.

import { describe, expect, it } from 'vitest';
import type { DiagnoseGoalEvent, DiagnoseReads } from '../act/diagnose-evidence';
import { FIX_BODY_MAX, VERSION_FIX_ROUNDS } from '../act/version-fix';
import { BlockedTracker, blockedCopy, openBlockedAll } from '../tell/blocked';
import { type World, world } from './question-fixtures';
import { V0 } from './version-fixtures';

const VV = 'vv-v0-000000000000';
const KEY = `sk-ant-api03-${'A'.repeat(40)}`;

/** The verify goal's newest verdict: c1 and c3 fail (c1's evidence carries a secret), c2 passes. */
const FAILING: DiagnoseReads = {
  goal: () => ({ status: 'exhausted', errorText: null }),
  events: () => [],
  attempts: () => [
    { verdict: null },
    {
      verdict: {
        perCriterion: [
          { id: 'c1', pass: false, gap: 'login returns 500', evidence: `stdout: boom ${KEY}` },
          { id: 'c2', pass: true, evidence: 'ok' },
          { id: 'c3', status: 'fail', gap: 'no rate limit', evidence: 'x'.repeat(5_000) },
        ],
      },
    },
  ],
};

/** A verify goal that ended on an error D1 knows. */
const erroring = (error: string): DiagnoseReads => ({
  goal: () => ({ status: 'failed', errorText: error }),
  events: (): DiagnoseGoalEvent[] => [{ eventType: 'error', payload: { error }, createdAt: 1 }],
});

/** v0 locked; two done build items and the verify item last, `failed` on goal `gv1`. */
async function seeded(reads: DiagnoseReads, mode: 'yolo' | 'standard' = 'yolo'): Promise<World> {
  const w = world(mode, { versions: [V0], diagnoseReads: reads });
  expect(await w.versions.advance(w.h.mission(), w.c)).toEqual({ locked: 'v0' });
  for (const [id, rank] of [
    ['p1', 1],
    ['p2', 2],
    [VV, 3],
  ] as const) {
    w.h.store.insertBacklogItem({
      id,
      missionId: 'm1',
      versionId: 'v0',
      sourceKind: 'plan',
      title: id === VV ? 'Verify v0 on main' : id,
      bodyMd: `Do ${id}`,
      kind: 'code',
      rank,
    });
  }
  w.h.store.setBacklogState('p1', 'done');
  w.h.store.setBacklogState('p2', 'done');
  w.h.store.setBacklogState(VV, 'failed', undefined, 'gv1');
  return w;
}

const item = (w: World, id: string) => w.h.store.listBacklog('m1').find((i) => i.id === id);
const fixes = (w: World) =>
  w.h.store
    .listBacklog('m1')
    .filter((i) => i.id.startsWith('vfix-'))
    .sort((a, b) => a.rank - b.rank);
const payloads = (w: World, kind: string) =>
  w.h.store
    .listEvents('m1')
    .filter((e) => e.kind === kind)
    .map((e) => ({ refId: e.refId, actor: e.actor, p: JSON.parse(e.payloadJson) }));
const run = (w: World) => w.h.bridge.run(w.h.mission(), w.c);

describe('a failed verify item becomes fix items', () => {
  it('one per failing check, with the gap and the redacted, clipped evidence, ranked before the verify item', async () => {
    const w = await seeded(FAILING);
    await run(w);
    const [f1, f3, ...rest] = fixes(w);
    expect(rest).toEqual([]);
    expect([f1?.title, f3?.title]).toEqual(['Fix: c1', 'Fix: c3']);
    expect(f1).toMatchObject({
      sourceKind: 'plan',
      versionId: 'v0',
      kind: 'code',
      state: 'proposed',
    });
    expect(f1?.bodyMd).toContain('login returns 500 Evidence: stdout: boom');
    expect(f1?.bodyMd).not.toContain(KEY);
    expect(f3?.bodyMd.length).toBeLessThanOrEqual(FIX_BODY_MAX);
    // Between the last build item (rank 2) and the verify item (rank 3), in check order.
    expect(f1?.rank).toBeGreaterThan(2);
    expect(f1?.rank).toBeLessThan(f3?.rank ?? 0);
    expect(f3?.rank).toBeLessThan(3);
    const events = payloads(w, 'backlog_item').filter((e) => e.refId?.startsWith('vfix-'));
    expect(events.map((e) => e.p)).toEqual([
      expect.objectContaining({
        role: 'version_fix',
        from: 'gv1',
        version_id: 'v0',
        check_id: 'c1',
      }),
      expect.objectContaining({
        role: 'version_fix',
        from: 'gv1',
        version_id: 'v0',
        check_id: 'c3',
      }),
    ]);
    // The verify item is adopted again, as the mission (no auto-retry spent), and waits for the fixes.
    expect(item(w, VV)?.state).toBe('adopted');
    const retry = payloads(w, 'decision').find((e) => e.refId === VV);
    expect(retry?.actor).toBe('mission:m1');
    expect(retry?.p).toMatchObject({ decision: 'retry' });
    expect(w.goals.calls.map((c) => c.backlogItemId)).not.toContain(VV);
    // Never skipped, never asked about.
    expect(payloads(w, 'decision').some((e) => e.p.tool === 'item_skip')).toBe(false);
    expect(payloads(w, 'question')).toEqual([]);
  });

  it('is idempotent per verify goal: a second run writes nothing new', async () => {
    const w = await seeded(FAILING);
    await run(w);
    const before = w.h.store.listEvents('m1').length;
    w.h.store.setBacklogState(VV, 'failed', undefined, 'gv1');
    await run(w);
    expect(fixes(w)).toHaveLength(2);
    // Only the verify item's retry is new (plus the fix items' adoption).
    const fresh = w.h.store.listEvents('m1').slice(before);
    expect(fresh.filter((e) => e.kind === 'backlog_item')).toEqual([]);
  });

  it(`caps at ${VERSION_FIX_ROUNDS} rounds, then blocks with version_verify_failed naming the checks`, async () => {
    const w = await seeded(FAILING);
    for (let n = 1; n <= VERSION_FIX_ROUNDS; n++) {
      w.h.store.setBacklogState(VV, 'failed', undefined, `gv${n}`);
      await run(w);
      expect(item(w, VV)?.state, `round ${n}`).toBe('adopted');
    }
    expect(fixes(w)).toHaveLength(2 * VERSION_FIX_ROUNDS);
    w.h.store.setBacklogState(VV, 'failed', undefined, 'gv4');
    await run(w);
    expect(fixes(w)).toHaveLength(2 * VERSION_FIX_ROUNDS);
    expect(item(w, VV)?.state).toBe('failed');
    const fyi = payloads(w, 'fyi').find((e) => e.p.code === 'version_verify_failed');
    expect(fyi?.p).toMatchObject({ item_id: VV, goal_id: 'gv4', checks: ['c1', 'c3'] });
    const tracker = new BlockedTracker({ store: w.h.view, audit: w.h.audit });
    tracker.observe(w.h.mission(), w.c, {});
    const open = openBlockedAll(w.h.store.listEvents('m1')).map((r) => r.code);
    expect(open).toContain('version_verify_failed');
    expect(open).not.toContain('diagnosis_blocked');
    const copy = blockedCopy(
      'version_verify_failed',
      'm1',
      undefined,
      [VV, 'Verify v0 on main', 'gv4', 'c1, c3'].join('\n'),
    );
    expect(copy.sentence).toBe(
      'Verify v0 on main still fails after 3 rounds of fixes, on: c1, c3. Goal: /goals/gv4.',
    );
    expect(copy.fix).toContain(`\`ethos missions idea m1 ${VV} retry\``);
  });
});

describe('D1 keeps the failures that are not the product', () => {
  it('an Ethos bug parks the verify item under YOLO and writes no fix item', async () => {
    const w = await seeded(erroring('Codex Responses API stream error: no detail'));
    await run(w);
    expect(fixes(w)).toEqual([]);
    expect(item(w, VV)?.state).toBe('parked');
  });

  it('an environment failure blocks with the fix and writes no fix item', async () => {
    const w = await seeded(erroring('Cannot connect to the Docker daemon'));
    await run(w);
    expect(fixes(w)).toEqual([]);
    expect(item(w, VV)?.state).toBe('failed');
    const d = payloads(w, 'item_diagnosed')[0]?.p;
    expect(d).toMatchObject({ cause: 'environment', action: 'block' });
  });

  it('standard mode makes fix items too, without an owner question', async () => {
    const w = await seeded(FAILING, 'standard');
    await run(w);
    expect(fixes(w)).toHaveLength(2);
    expect(item(w, VV)?.state).toBe('adopted');
    expect(payloads(w, 'question')).toEqual([]);
  });
});
