// Live run 2026-12-09 (auth-flow-local): every v0 item was done and the verify goal landed `verified`, yet v0 stayed
// `in_progress` and the mission said only "Nothing has changed for several runs". Two items the mission itself turned
// down sat in the version: a CI fix it re-issued (`reissuedFixes`) and a version fix it superseded because the check
// failed in its own setup (`supersedeSetupFixes`). `achieveIfDone` left the re-issued one out of its own count but
// never told the verifier, which saw a `rejected` build item and refused (`suite_failed`) on every tick.
// Enforcer: `MissionVersions.#skipped` (act/versions.ts) names both to the verifier; `createVersionVerifier`
// (wiring) leaves out only what it is named.

import { describe, expect, it } from 'vitest';
import type { VersionVerifierPort } from '../act/versions';
import { fixSupersededRef } from '../retry-item';
import { BlockedTracker } from '../tell/blocked';
import { CHARTER } from './bridge-fixtures';
import { type World, world } from './question-fixtures';
import { V0, V1 } from './version-fixtures';

const CIFIX = 'cifix-69b15b158a7c';
const VFIX = 'vfix-v0-9a4d0b2cbd28';

/**
 * The verifier's item rule (`createVersionVerifier`): a version passes only when each of its plan items is done,
 * except a `rejected` one the caller names in `skipped`.
 */
function itemRuleVerifier(w: () => World) {
  const calls: Array<readonly string[]> = [];
  const port: VersionVerifierPort = {
    verify: async ({ versionId, skipped }) => {
      calls.push(skipped ?? []);
      const left = new Set(skipped ?? []);
      const passed = w()
        .h.store.listBacklog('m1')
        .filter((i) => i.sourceKind === 'plan' && i.versionId === versionId)
        .every((i) => i.state === 'done' || (i.state === 'rejected' && left.has(i.id)));
      return { passed, level: passed ? 'verified' : 'unverified' };
    },
  };
  return { port, calls };
}

function item(w: World, id: string, state: 'done' | 'proposed', rank: number) {
  w.h.store.insertBacklogItem({
    id,
    missionId: 'm1',
    versionId: 'v0',
    sourceKind: 'plan',
    title: id,
    bodyMd: 'x',
    kind: 'other',
    rank,
  });
  if (state === 'done') w.h.store.setBacklogState(id, 'done');
}

function backlogEvent(w: World, id: string, payload: Record<string, unknown>) {
  w.h.audit.append({
    missionId: 'm1',
    kind: 'backlog_item',
    actor: 'system',
    refStore: 'missions',
    refId: id,
    payload: { backlogItemId: id, sourceKind: 'plan', sourceRef: 'v0', ...payload },
  });
}

/** v0 in the live shape: build items and the verify item done, the two mission-rejected items, the re-issue done. */
async function live() {
  let ref: World | undefined;
  const verifier = itemRuleVerifier(() => ref as World);
  const w: World = world('yolo', { versions: [V0, V1], versionsDeps: { verifier: verifier.port } });
  ref = w;
  expect(await w.versions.advance(w.h.mission(), w.c)).toEqual({ locked: 'v0' });
  item(w, 'plan-v0-aabbb4f6cd8d', 'done', 1);
  item(w, 'plan-v0-8913fca6173b', 'done', 2);
  item(w, 'vv-v0-24b058275c4a', 'done', 3);
  // The first CI fix, turned down out_of_grant before it ran, then issued again; the re-issue is done.
  item(w, CIFIX, 'proposed', 4);
  backlogEvent(w, CIFIX, { version_id: 'v0', role: 'ci_fix', item_id: 'plan-v0-8913fca6173b' });
  w.h.machine.rejectByMission('m1', CIFIX, 'mission:auto', 'out_of_grant: github:npm/cli');
  item(w, `${CIFIX}-2`, 'done', 5);
  backlogEvent(w, `${CIFIX}-2`, { version_id: 'v0', role: 'ci_fix', reissue_of: CIFIX });
  // The version fix superseded because the verify's check failed in its own setup.
  item(w, VFIX, 'proposed', 6);
  backlogEvent(w, VFIX, { role: 'version_fix', version_id: 'v0', check_id: 'chromium-auth-e2e' });
  w.h.audit.append({
    missionId: 'm1',
    kind: 'fyi',
    actor: 'mission:auto',
    refStore: 'missions',
    refId: fixSupersededRef(VFIX),
    payload: { code: 'version_fix_superseded', backlog_item_id: VFIX },
  });
  w.h.machine.rejectByMission('m1', VFIX, 'mission:auto', 'the check failed in its own setup');
  return { w, verifier };
}

describe('items the mission rejected and replaced or superseded do not hold the version open', () => {
  it('the verifier is told both, so the version is achieved and the event lists them', async () => {
    const { w, verifier } = await live();
    expect(await w.versions.achieveIfDone(w.h.mission())).toEqual({ achieved: 'v0' });
    expect([...(verifier.calls[0] ?? [])].sort()).toEqual([CIFIX, VFIX].sort());
    expect(w.h.store.getVersion('m1', 'v0')?.state).toBe('achieved');
    const done = w.h.store.listEvents('m1').find((e) => e.kind === 'version_achieved');
    expect(JSON.parse(done?.payloadJson ?? '{}').skipped?.sort()).toEqual([CIFIX, VFIX].sort());
  });

  it('the re-issue not done yet still holds the version: real work is never passed over', async () => {
    const { w, verifier } = await live();
    w.h.store.setBacklogState(`${CIFIX}-2`, 'failed');
    expect(await w.versions.achieveIfDone(w.h.mission())).toMatchObject({
      blocked: 'item_not_done',
      dead: [{ id: `${CIFIX}-2`, state: 'failed' }],
    });
    expect(verifier.calls).toEqual([]);
  });

  it('a CI fix the mission turned down but never re-issued still blocks', async () => {
    const { w } = await live();
    const events = w.h.store.listEvents('m1');
    const reissue = events.find((e) => e.refId === `${CIFIX}-2` && e.kind === 'backlog_item');
    expect(reissue).toBeDefined();
    // A second, un-replaced fix in the same version.
    item(w, 'cifix-other', 'proposed', 7);
    backlogEvent(w, 'cifix-other', { version_id: 'v0', role: 'ci_fix' });
    w.h.machine.rejectByMission('m1', 'cifix-other', 'mission:auto', 'out_of_grant: x');
    expect(await w.versions.achieveIfDone(w.h.mission())).toMatchObject({
      blocked: 'item_not_done',
      dead: [{ id: 'cifix-other', state: 'rejected' }],
    });
  });
});

describe('no_progress names the achievement step when that is all that is left', () => {
  it('a version the final check refuses says so, never only "nothing has changed"', () => {
    const h = world('yolo').h;
    const tracker = new BlockedTracker({ store: h.view, audit: h.audit });
    // The first look only records where things stand; six more without progress open it (`AFTER`).
    for (let i = 0; i < 7; i++)
      tracker.observe(h.mission(), CHARTER, { achieve: { blocked: 'suite_failed' } });
    const open = h.store
      .listEvents('m1')
      .filter((e) => e.kind === 'blocked')
      .map((e) => JSON.parse(e.payloadJson) as Record<string, unknown>)
      .find((p) => p.code === 'no_progress' && p.cleared === false);
    expect(open?.sentence).toMatch(/every item of the current version is done/i);
    expect(open?.sentence).not.toMatch(/^Nothing has changed/);
    expect(open?.fix).toMatch(/`ethos missions show m1`/);
  });
});
