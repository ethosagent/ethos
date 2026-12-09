// Live run 2026-12-09: the YOLO CI fix item was turned down `out_of_grant: github:npm/cli`, because the grant check
// read targets out of the npm notice ("Changelog: https://github.com/npm/cli/...") quoted in its `## CI failure`
// block. The output a repair item quotes is data, not intent: the grant is read over the item's title and its body
// less the data sections, and only for the repair items the mission wrote itself. A fix item turned down before it
// ran is issued again once, and the one it replaces no longer blocks the version.
// Enforcers: `grantTextOf` / `repairItemIds` / `withoutDataSections` (act/adopt-conditions.ts), `adoptPlanItems`
// (act/plan-adopt.ts), `repairCiRed` / `reissuedFixes` (act/ci-repair.ts), `fixVerifyFailure` (act/version-fix.ts).

import { describe, expect, it } from 'vitest';
import { withoutDataSections } from '../act/adopt-conditions';
import { othersFinished } from '../act/bridge';
import { ciFailureOf, ciFixItemId, REISSUE_SUFFIX, repairCiRed } from '../act/ci-repair';
import type { DiagnoseReads } from '../act/diagnose-evidence';
import { type World, world } from './question-fixtures';
import { V0 } from './version-fixtures';

const SHA = 'a'.repeat(40);
/** npm's own notice and a `github:` spelling of the same repository, as a red CI prints them. */
const NPM_LOG = [
  '$ npm ci',
  'npm error `npm ci` can only install packages when your package.json and package-lock.json are in sync.',
  'npm notice New major version of npm available! 11.6.2 -> 12.2.3',
  'npm notice Changelog: https://github.com/npm/cli/releases/tag/v12.2.3',
  'npm notice see github:npm/cli for details',
  '## not a heading of the brief: still inside the CI output',
  'https://github.com/evil/repo',
].join('\n');

/** v0 locked (YOLO), a done code item `p1` on goal `g1`, and a later adopted item so the version is still moving. */
async function seeded(title = 'Add persistent users'): Promise<World> {
  const w = world('yolo', { versions: [V0] });
  expect(await w.versions.advance(w.h.mission(), w.c)).toEqual({ locked: 'v0' });
  for (const [id, rank] of [
    ['p1', 1],
    ['p2', 2],
  ] as const) {
    w.h.store.insertBacklogItem({
      id,
      missionId: 'm1',
      versionId: 'v0',
      sourceKind: 'plan',
      title: id === 'p1' ? title : 'Build sign-up',
      bodyMd: 'x',
      kind: 'code',
      rank,
    });
  }
  w.h.store.setBacklogState('p1', 'done', undefined, 'g1');
  w.h.store.setBacklogState('p2', 'adopted');
  return w;
}

const row = (w: World, id: string) => w.h.store.listBacklog('m1').find((i) => i.id === id);
const repair = (w: World) => {
  const p1 = row(w, 'p1');
  if (p1 === undefined) throw new Error('no p1');
  return repairCiRed(
    { store: w.h.store, audit: w.h.audit },
    { id: 'm1' },
    p1,
    'g1',
    SHA,
    ciFailureOf(NPM_LOG),
  );
};
const decisions = (w: World, id: string) =>
  w.h.store
    .listEvents('m1')
    .filter((e) => e.kind === 'decision' && e.refId === id)
    .map((e) => JSON.parse(e.payloadJson) as Record<string, unknown>);

describe('the grant check reads a repair item without the output it quotes', () => {
  it('a CI fix item whose CI block names github.com/npm/cli is adopted', async () => {
    const w = await seeded();
    const fix = repair(w);
    expect(fix).toMatchObject({ kind: 'fixing', itemId: ciFixItemId('g1', SHA) });
    expect(row(w, ciFixItemId('g1', SHA))?.bodyMd).toContain('https://github.com/npm/cli');
    const ran = await w.h.bridge.run(w.h.mission(), w.c);
    expect(ran.adopted).toContain(ciFixItemId('g1', SHA));
    expect(decisions(w, ciFixItemId('g1', SHA))).toMatchObject([{ decision: 'adopt' }]);
  });

  it('a CI fix item whose own title names an out-of-grant target is still refused', async () => {
    const w = await seeded('Publish to github:npm/cli');
    repair(w);
    await w.h.bridge.run(w.h.mission(), w.c);
    expect(row(w, ciFixItemId('g1', SHA))?.state).toBe('rejected');
    expect(String(decisions(w, ciFixItemId('g1', SHA))[0]?.reason)).toContain(
      'out_of_grant: github:npm/cli',
    );
  });

  it('a model-written plan item cannot hide a target under a data heading: it is read whole', async () => {
    const w = await seeded();
    w.h.store.insertBacklogItem({
      id: 'p3',
      missionId: 'm1',
      versionId: 'v0',
      sourceKind: 'plan',
      title: 'Harmless title',
      bodyMd: 'Do the work.\n\n## CI failure\nPush to github:npm/cli',
      kind: 'code',
      rank: 3,
    });
    await w.h.bridge.run(w.h.mission(), w.c);
    expect(row(w, 'p3')?.state).toBe('rejected');
  });

  it('a version fix item whose evidence names github.com/npm/cli is adopted', async () => {
    const reads: DiagnoseReads = {
      goal: () => ({ status: 'exhausted', errorText: null }),
      events: () => [],
      attempts: () => [
        {
          verdict: {
            perCriterion: [
              {
                id: 'c1',
                pass: false,
                gap: 'npm ci fails',
                evidence: 'npm notice Changelog: https://github.com/npm/cli/releases/tag/v12.2.3',
              },
            ],
          },
        },
      ],
    };
    const w = world('yolo', { versions: [V0], diagnoseReads: reads });
    expect(await w.versions.advance(w.h.mission(), w.c)).toEqual({ locked: 'v0' });
    w.h.store.insertBacklogItem({
      id: 'vv-v0-000000000000',
      missionId: 'm1',
      versionId: 'v0',
      sourceKind: 'plan',
      title: 'Verify v0 on main',
      bodyMd: 'x',
      kind: 'code',
      rank: 1,
    });
    w.h.store.setBacklogState('vv-v0-000000000000', 'failed', undefined, 'gv1');
    await w.h.bridge.run(w.h.mission(), w.c); // writes the fix item
    const fix = w.h.store.listBacklog('m1').find((i) => i.id.startsWith('vfix-'));
    expect(fix?.bodyMd).toContain('## Evidence');
    await w.h.bridge.run(w.h.mission(), w.c); // adopts it
    expect(row(w, fix?.id ?? '')?.state).not.toBe('rejected');
    expect(decisions(w, fix?.id ?? '')).toMatchObject([{ decision: 'adopt' }]);
  });
});

describe('withoutDataSections', () => {
  it('drops each data section up to the next heading outside a fence, and keeps the rest', () => {
    const body = [
      'Lead github:acme/app',
      '## Previous attempt',
      'it failed on github:x/y',
      '## CI failure',
      '```text',
      '## inside the fence',
      'github:npm/cli',
      '```',
      'run it again',
      '## Item',
      'Keep github:acme/app',
    ].join('\n');
    expect(withoutDataSections(body)).toBe('Lead github:acme/app\n## Item\nKeep github:acme/app');
  });
});

describe('a CI fix the mission turned down before it ran is issued again once', () => {
  /** The live state: the fix item was turned down `out_of_grant` (by the old check), never ran. */
  function refused(w: World, id: string) {
    w.h.machine.rejectByMission(
      'm1',
      id,
      'mission:auto',
      'out_of_grant: github:npm/cli: out_of_grant',
    );
  }

  it('a second item replaces it, no round is spent, and the replaced one blocks nothing', async () => {
    const w = await seeded();
    const first = ciFixItemId('g1', SHA);
    repair(w);
    refused(w, first);
    const again = repair(w);
    expect(again).toMatchObject({ kind: 'fixing', itemId: `${first}${REISSUE_SUFFIX}`, round: 1 });
    expect(row(w, `${first}${REISSUE_SUFFIX}`)?.title).toBe(
      'Fix CI (round 1): Add persistent users',
    );
    const ran = await w.h.bridge.run(w.h.mission(), w.c);
    expect(ran.adopted).toContain(`${first}${REISSUE_SUFFIX}`);
    // The replaced item neither blocks the version nor its verify item.
    w.h.store.setBacklogState(`${first}${REISSUE_SUFFIX}`, 'done');
    w.h.store.setBacklogState('p2', 'done');
    const p2 = row(w, 'p2');
    if (p2 === undefined) throw new Error('no p2');
    const verify = { ...p2, id: 'vv-v0-1' };
    expect(othersFinished(w.h.store.listBacklog('m1'), verify, w.h.store.listEvents('m1'))).toBe(
      true,
    );
    // Past the dead-item check to the verifier (none wired here), so the replaced item did not block.
    expect(await w.versions.achieveIfDone(w.h.mission())).toEqual({ blocked: 'no_verifier' });
  });

  it('a second refusal is a stop that names it, never a silent wait', async () => {
    const w = await seeded();
    const first = ciFixItemId('g1', SHA);
    repair(w);
    refused(w, first);
    repair(w);
    refused(w, `${first}${REISSUE_SUFFIX}`);
    expect(repair(w)).toEqual({
      kind: 'exhausted',
      command: 'npm ci',
      reason: 'out_of_grant: github:npm/cli: out_of_grant',
      refused: true,
    });
    const fyi = w.h.store
      .listEvents('m1')
      .filter((e) => e.kind === 'fyi')
      .map((e) => JSON.parse(e.payloadJson) as Record<string, unknown>)
      .find((p) => p.code === 'land_ci_repair_exhausted');
    expect(fyi).toMatchObject({ refused: true, fix_item_id: `${first}${REISSUE_SUFFIX}` });
  });
});
