// A failing check whose own setup failed before its tests ran (live mission auth-flow-local, verify goal
// g_5fc84b9377b24b38: `npx playwright install --with-deps chromium` asked for root in the non-root box, "su:
// Authentication failure") is the check's fault, not the code's. Enforcers: `checkSetupFailure` (act/check-setup.ts),
// `classifyFailure` (act/diagnose.ts), `verifyFailed` (act/retry-failed.ts), `supersedeSetupFixes`
// (act/version-fix.ts, run by `adoptPlanItems`), `skippedByMission` (retry-item.ts), `buildGoalBrief`.

import { describe, expect, it } from 'vitest';
import { CHECK_SETUP_RULE, checkSetupFailure } from '../act/check-setup';
import { classifyFailure } from '../act/diagnose';
import type { DiagnoseReads } from '../act/diagnose-evidence';
import { type World, world } from './question-fixtures';
import { V0 } from './version-fixtures';

const VV = 'vv-v0-000000000000';
const FIX = 'vfix-v0-9a4d0b2cbd28';

/** The live verdict's gap for chromium-auth-e2e, verbatim (stderr tail after the verifier's line). */
const LIVE_GAP =
  'Install locked dependencies and Chromium, then run the full browser auth journey against the Playwright-managed localhost:3000 application; all E2E cases must pass and emit JUnit at /out/junit.xml.: exit code 1; the junit report is missing: the check must write it to /out/junit.xml (for jest-junit set JEST_JUNIT_OUTPUT_FILE=/out/junit.xml; for vitest use --outputFile.junit=/out/junit.xml)\nenv ZERO_AR_DATE=1 node-gyp-build)\nnpm warn install-scripts   better-sqlite3@12.11.1 (install: prebuild-install || node-gyp rebuild --release)\nnpm warn install-scripts   esbuild@0.28.2 (postinstall: node install.js)\nnpm warn install-scripts\nnpm warn install-scripts Run `npm install-scripts ls` to review, or `npm install-scripts approve <pkg>` to allow.\nnpm notice\nnpm notice New major version of npm available! 11.21.3 -> 12.2.3\nnpm notice\nPassword: su: Authentication failure';

const verdictReads = (gap: string): DiagnoseReads => ({
  goal: () => ({ status: 'exhausted', errorText: null }),
  events: () => [],
  attempts: () => [
    {
      verdict: {
        perCriterion: [
          { id: 'strict-build-and-auth-tests', pass: true, evidence: '43 passed' },
          { id: 'chromium-auth-e2e', pass: false, status: 'fail', gap, evidence: 'exit code 1' },
        ],
      },
    },
  ],
});
const LIVE = verdictReads(LIVE_GAP);

const rejected = (gap: string) =>
  classifyFailure({
    signals: [{ kind: 'rejected', text: gap, gaps: [gap], at: 1 }],
    interrupted: false,
  });

describe('a check whose own setup failed is not the code', () => {
  it('reads the live outputs as a setup failure the lint should have caught', () => {
    expect(checkSetupFailure([LIVE_GAP])).toEqual({
      line: 'Password: su: Authentication failure',
      lintable: true,
    });
    expect(
      checkSetupFailure([
        'Failed to install browsers\nError: Installation process exited with code: 1',
      ])?.lintable,
    ).toBe(true);
    const d = classifyFailure({
      signals: [],
      interrupted: false,
      failingChecks: ['chromium-auth-e2e: x'],
      checkSetup: checkSetupFailure([LIVE_GAP]),
    });
    expect(d).toMatchObject({
      cause: 'spec',
      rule: CHECK_SETUP_RULE,
      action: 'retry',
      ethosBug: true,
    });
    expect(d.excerpt).toBe('Password: su: Authentication failure');
  });

  it('knows sudo and apt refusals, flagged an Ethos bug only when the lint covers them', () => {
    for (const out of [
      'boom\nsudo: a terminal is required to read the password',
      'x\nE: Could not open lock file /var/lib/dpkg/lock-frontend - open (13: Permission denied)',
    ]) {
      expect(rejected(`setup: exit code 100\n${out}`)).toMatchObject({
        rule: CHECK_SETUP_RULE,
        ethosBug: false,
      });
    }
  });

  it('keeps failing_checks when the tests ran and failed, or nothing set up failed', () => {
    expect(rejected('e2e: exit code 1\n3 failed\nsudo: a terminal is required').rule).toBe(
      'failing_checks',
    );
    expect(rejected('e2e: exit code 1\nExpected 200, got 500').rule).toBe('failing_checks');
  });

  it('blocks after the redrafts are spent', () => {
    const d = classifyFailure({
      signals: [{ kind: 'rejected', text: LIVE_GAP, gaps: [LIVE_GAP], at: 1 }],
      interrupted: false,
      previous: [CHECK_SETUP_RULE, CHECK_SETUP_RULE],
    });
    expect(d).toMatchObject({ rule: CHECK_SETUP_RULE, action: 'block' });
  });
});

/** v0 locked; two done build items, then the verify item. */
async function seeded(reads: DiagnoseReads): Promise<World> {
  const w = world('yolo', { versions: [V0], diagnoseReads: reads });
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
  return w;
}

const item = (w: World, id: string) => w.h.store.listBacklog('m1').find((i) => i.id === id);
const fixes = (w: World) => w.h.store.listBacklog('m1').filter((i) => i.id.startsWith('vfix-'));
const payloads = (w: World, kind: string) =>
  w.h.store
    .listEvents('m1')
    .filter((e) => e.kind === kind)
    .map((e) => ({ refId: e.refId, actor: e.actor, p: JSON.parse(e.payloadJson) }));
const briefOf = (w: World, id: string) =>
  w.goals.calls.filter((c) => c.backlogItemId === id).at(-1)?.bodyMd ?? '';

describe('a verify item whose check setup failed redrafts its checks', () => {
  it('re-runs the verify with a fresh goal and a "## Checks" note, and writes no fix item', async () => {
    const w = await seeded(LIVE);
    w.h.store.setBacklogState(VV, 'failed', undefined, 'gv1');
    await w.h.bridge.run(w.h.mission(), w.c);
    expect(fixes(w)).toEqual([]);
    const d = payloads(w, 'item_diagnosed')[0]?.p;
    expect(d).toMatchObject({
      rule: CHECK_SETUP_RULE,
      cause: 'spec',
      action: 'retry',
      ethos_bug: true,
    });
    const retry = payloads(w, 'decision').find((e) => e.refId === VV && e.p.decision === 'retry');
    expect(retry?.actor).toBe('mission:m1');
    // A fresh goal, the setup failure in its brief.
    await w.h.bridge.run(w.h.mission(), w.c);
    expect(item(w, VV)?.state).toBe('in_goal');
    const brief = briefOf(w, VV);
    expect(brief).toContain('## Checks');
    expect(brief).toContain('su: Authentication failure');
    expect(brief).toContain('--with-deps');
  });

  it('a code item retries with the same note (the redraft path), not a plain fix-the-code retry', async () => {
    const w = await seeded(LIVE);
    w.h.store.setBacklogState('p2', 'failed', undefined, 'g2');
    await w.h.bridge.run(w.h.mission(), w.c);
    expect(payloads(w, 'item_diagnosed')[0]?.p).toMatchObject({
      rule: CHECK_SETUP_RULE,
      action: 'retry',
    });
    await w.h.bridge.run(w.h.mission(), w.c);
    expect(briefOf(w, 'p2')).toContain('## Checks');
    expect(briefOf(w, 'p2')).toContain('su: Authentication failure');
  });
});

describe('live recovery: the old diagnosis on the new code', () => {
  /** The live state: the old `failing_checks` diagnosis, a proposed fix item and the verify item re-adopted. */
  async function live(): Promise<World> {
    const w = await seeded(LIVE);
    w.h.store.setBacklogState(VV, 'failed', undefined, 'gv1');
    w.h.audit.append({
      missionId: 'm1',
      kind: 'item_diagnosed',
      actor: 'mission:auto',
      refStore: 'missions',
      refId: `diagnose:${VV}:gv1`,
      payload: {
        item_id: VV,
        goal_id: 'gv1',
        cause: 'agent_code',
        rule: 'failing_checks',
        summary: 'its checks still failed when its attempts ran out',
        evidence_excerpt: 'chromium-auth-e2e: Install locked dependencies and Chromium',
        action: 'retry',
        ethos_bug: false,
        counted: true,
        gaps: [LIVE_GAP.slice(0, 600)],
        via: 'mission_yolo',
      },
    });
    w.h.store.insertBacklogItem({
      id: FIX,
      missionId: 'm1',
      versionId: 'v0',
      sourceKind: 'plan',
      sourceRef: 'v0',
      title: 'Fix: chromium-auth-e2e',
      bodyMd: 'Make this failing check pass.',
      kind: 'code',
      rank: 2.5,
    });
    w.h.audit.append({
      missionId: 'm1',
      kind: 'backlog_item',
      actor: 'system',
      refStore: 'missions',
      refId: FIX,
      payload: {
        backlogItemId: FIX,
        role: 'version_fix',
        from: 'gv1',
        version_id: 'v0',
        check_id: 'chromium-auth-e2e',
      },
    });
    w.h.machine.retryByMission(
      'm1',
      VV,
      'mission:m1',
      'fix round 1 of 3: verify again once the fix items are done',
    );
    return w;
  }

  it('turns the fix item down, never starts it, and re-runs the verify with a fresh goal and the note', async () => {
    const w = await live();
    await w.h.bridge.run(w.h.mission(), w.c);
    expect(item(w, FIX)?.state).toBe('rejected');
    expect(w.goals.calls.map((c) => c.backlogItemId)).not.toContain(FIX);
    const turnedDown = payloads(w, 'decision').find((e) => e.refId === FIX);
    expect(turnedDown).toMatchObject({ actor: 'mission:auto', p: { decision: 'reject' } });
    const superseding = payloads(w, 'item_diagnosed').at(-1);
    expect(superseding?.p).toMatchObject({
      item_id: VV,
      goal_id: 'gv1',
      rule: CHECK_SETUP_RULE,
      counted: false,
    });
    // The verify item starts at once: the turned-down fix item does not hold the version.
    expect(item(w, VV)?.state).toBe('in_goal');
    expect(briefOf(w, VV)).toContain('su: Authentication failure');
    // Idempotent: a second run writes no second supersede.
    const before = w.h.store.listEvents('m1').length;
    await w.h.bridge.run(w.h.mission(), w.c);
    const fresh = w.h.store.listEvents('m1').slice(before);
    expect(fresh.filter((e) => e.kind === 'item_diagnosed')).toEqual([]);
  });

  it('leaves a fix item alone when the verify failure was the code', async () => {
    const w = await seeded(verdictReads('e2e: exit code 1\n2 failed'));
    w.h.store.setBacklogState(VV, 'failed', undefined, 'gv1');
    await w.h.bridge.run(w.h.mission(), w.c);
    expect(fixes(w)).toHaveLength(1);
    await w.h.bridge.run(w.h.mission(), w.c);
    expect(fixes(w)[0]?.state).not.toBe('rejected');
  });
});
