// A YOLO mission repairs a red CI on a done goal's checked commit itself: ONE fix item per (goal, commit), ranked
// right after the red item so it builds on that commit, its brief carrying the CI output; the fix lands and the red
// commit with it. At most `CI_FIX_ROUNDS` rounds per lineage, then `ci_repair_exhausted` (a stop, not a question).
// Standard mode keeps the owner's `ci_red`. Enforcers: `repairCiRed` / `ciFailureOf` (act/ci-repair.ts) and
// `MissionLander.#repairCi` (act/land.ts).

import type { BacklogItem, MissionEvent, NewBacklogItem } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { CI_FIX_ROUNDS, ciFailureOf, ciFixItemId } from '../act/ci-repair';
import { type LandPort, MissionLander } from '../act/land';
import type { MissionAudit } from '../tell/audit';
import { blockedCopy } from '../tell/blocked';
import { missionFeedOf } from '../tell/feed';

const SHA_A = 'a'.repeat(40);
const SHA_F1 = '1'.repeat(40);
const SHA_F2 = '2'.repeat(40);

const NPM_LOG = [
  '$ npm ci && npx tsc --noEmit && npm test',
  'npm error code EUSAGE',
  'npm error',
  'npm error `npm ci` can only install packages when your package.json and package-lock.json or npm-shrinkwrap.json are in sync. Please update your lock file with `npm install` before continuing.',
  'npm error',
  "npm error Invalid: lock file's argon2@0.45.2 does not satisfy argon2@0.44.0",
  'npm error Missing: bindings@1.5.0 from lock file',
  'npm error A complete log of this run can be found in: /root/.npm/_logs/x-debug-0.log',
].join('\n');

interface Goal {
  verificationLevel: string;
  verifiedSha: string | null;
}

function rig(o: { yolo?: boolean; red?: string[]; log?: string } = {}) {
  const items: BacklogItem[] = [
    { id: 'p1', state: 'done', goalId: 'g1', rank: 1, title: 'Add users' },
    { id: 'p2', state: 'adopted', goalId: null, rank: 2, title: 'Add login' },
  ].map(
    (i) =>
      ({
        sourceKind: 'plan',
        versionId: 'v0',
        milestoneId: null,
        kind: 'code',
        bodyMd: '',
        ...i,
      }) as never,
  );
  const goals: Record<string, Goal> = { g1: { verificationLevel: 'verified', verifiedSha: SHA_A } };
  const red = new Set(o.red ?? [SHA_A]);
  const events: MissionEvent[] = [];
  const log: string[] = [];
  let n = 0;
  const port: LandPort = {
    remoteOf: async () => '/srv/app.git',
    onDefault: async () => false,
    call: async (_m, goalId, tool, args) => {
      log.push(`${tool}:${goalId}:${args.sha.slice(0, 1)}`);
      if (tool === 'git_merge' && red.has(args.sha)) {
        return { ok: false, code: 'ci_not_green', detail: 'red' };
      }
      return { ok: true };
    },
    yoloOf: async () => o.yolo ?? true,
    ciLogOf: async () => o.log ?? NPM_LOG,
  };
  const append = (e: { kind: string; refId?: string; payload: Record<string, unknown> }) => {
    n += 1;
    events.push({
      id: `e${n}`,
      at: `2026-12-09T00:00:${String(n).padStart(2, '0')}Z`,
      missionId: 'm1',
      kind: e.kind,
      actor: 'system',
      refStore: 'missions',
      refId: e.refId ?? null,
      payloadJson: JSON.stringify(e.payload),
    } as never);
    return {} as never;
  };
  const audit = { append } as unknown as Pick<MissionAudit, 'append'>;
  const hasEvent = (_m: string, kind: string, refId: string) =>
    events.some((e) => e.kind === kind && e.refId === refId);
  const store = {
    getMission: () => ({ id: 'm1', level: 2 }) as never,
    listBacklog: () => items,
    hasEvent,
    listEvents: () => events,
    insertBacklogItem: (i: NewBacklogItem) => {
      items.push({
        versionId: null,
        milestoneId: null,
        sourceRef: null,
        goalId: null,
        ...i,
        state: 'proposed',
      } as never);
      return {} as never;
    },
  };
  const lander = new MissionLander({
    view: store,
    goals: { get: (id) => (goals[id] ?? null) as never },
    audit,
    port,
    ciRepair: { store: store as never, audit },
  });
  /** The fix item `id` finished: its goal `goalId` verified at `sha`. */
  const finish = (id: string, goalId: string, sha: string) => {
    const it = items.find((i) => i.id === id) as { state: string; goalId: string | null };
    it.state = 'done';
    it.goalId = goalId;
    goals[goalId] = { verificationLevel: 'verified', verifiedSha: sha };
  };
  return {
    items,
    events,
    log,
    red,
    finish,
    land: () => lander.landVerified({ id: 'm1', level: 2 } as never),
    fixes: () => items.filter((i) => i.id.startsWith('cifix-')),
    of: (kind: string) => events.filter((e) => e.kind === kind),
  };
}

describe('YOLO repairs a red CI on a done goal (ci_failed)', () => {
  it('writes exactly one fix item after the red item, its brief carrying the CI output, and asks nothing', async () => {
    const r = rig();
    const out = await r.land();
    expect(out.ciNotGreen).toBe(false);
    expect(out.blocked).toBeUndefined();
    const fixes = r.fixes();
    expect(fixes).toHaveLength(1);
    const fix = fixes[0] as BacklogItem;
    expect(fix.id).toBe(ciFixItemId('g1', SHA_A));
    // Between the red item and the next one: the seed builds it on g1's checked commit (`earlierWorkOf`).
    expect(fix.rank).toBeGreaterThan(1);
    expect(fix.rank).toBeLessThan(2);
    expect(fix.versionId).toBe('v0');
    expect(fix.kind).toBe('code');
    expect(fix.bodyMd).toContain('## Previous attempt');
    expect(fix.bodyMd).toContain('## CI failure');
    expect(fix.bodyMd).toContain("lock file's argon2@0.45.2 does not satisfy argon2@0.44.0");
    expect(fix.bodyMd).toContain('`npm ci && npx tsc --noEmit && npm test`');
    expect(fix.bodyMd).toContain(SHA_A);
    // No owner question, and not the owner's `ci_red`.
    expect(r.of('question')).toEqual([]);
    expect(r.events.some((e) => e.refId === 'land:g1:ci_red')).toBe(false);
    const be = r.of('backlog_item');
    expect(be).toHaveLength(1);
    expect(JSON.parse(be[0]?.payloadJson ?? '{}')).toMatchObject({
      role: 'ci_fix',
      from: 'g1',
      root: 'p1',
      round: 1,
      sha: SHA_A,
    });
  });

  it('the live feed (and so the now line) says CI failed on the goal, why, and the fix scheduled', async () => {
    const r = rig();
    await r.land();
    const rows = missionFeedOf({ events: r.events, items: new Map() });
    const id = ciFixItemId('g1', SHA_A);
    expect(rows.at(-1)?.sentence).toBe(
      `CI failed on goal g1: \`npm ci\` can only install packages when your package.json and package-lock.json or npm-shrinkwrap.json are in sync. Please update your lock file with \`npm install\` before continuing.; scheduled fix ${id}.`,
    );
  });

  it('a duplicate ci_failed for the same commit (another tick) writes no second item, event or note', async () => {
    const r = rig();
    await r.land();
    await r.land();
    await r.land();
    expect(r.fixes()).toHaveLength(1);
    expect(r.of('backlog_item')).toHaveLength(1);
    expect(r.of('fyi')).toHaveLength(1);
  });

  it('once the fix is done, its commit lands (carrying the red one); nothing lands while it runs', async () => {
    const r = rig();
    await r.land();
    expect(r.log.filter((l) => l.startsWith('git_merge:gF1'))).toEqual([]);
    r.finish(ciFixItemId('g1', SHA_A), 'gF1', SHA_F1);
    const out = await r.land();
    expect(r.log.slice(-2)).toEqual(['git_push:gF1:1', 'git_merge:gF1:1']);
    expect(out.ciNotGreen).toBe(false);
  });

  it(`after ${CI_FIX_ROUNDS} rounds stops with ci_repair_exhausted naming the command and the cause`, async () => {
    const r = rig({ red: [SHA_A, SHA_F1, SHA_F2] });
    await r.land();
    const f1 = ciFixItemId('g1', SHA_A);
    r.finish(f1, 'gF1', SHA_F1);
    await r.land();
    const f2 = ciFixItemId('gF1', SHA_F1);
    expect(r.fixes().map((i) => i.id)).toEqual([f1, f2]);
    expect(JSON.parse(r.of('backlog_item')[1]?.payloadJson ?? '{}')).toMatchObject({
      root: 'p1',
      round: 2,
    });
    r.finish(f2, 'gF2', SHA_F2);
    const out = await r.land();
    expect(r.fixes()).toHaveLength(2);
    expect(out.ciNotGreen).toBe(false);
    expect(out.ciRepairExhausted).toEqual({
      goalId: 'gF2',
      command: 'npm ci && npx tsc --noEmit && npm test',
      reason: expect.stringContaining('`npm ci` can only install packages'),
    });
    const note = r.of('fyi').find((e) => e.refId?.startsWith('ci-repair-exhausted:'));
    expect(JSON.parse(note?.payloadJson ?? '{}')).toMatchObject({
      code: 'land_ci_repair_exhausted',
      tail: expect.stringContaining('argon2@0.45.2'),
    });
    expect(r.of('question')).toEqual([]);
    // Exhausted again on the next tick: still no third item and one note.
    await r.land();
    expect(r.fixes()).toHaveLength(2);
    expect(r.of('fyi').filter((e) => e.refId?.startsWith('ci-repair-exhausted:'))).toHaveLength(1);
    const copy = blockedCopy(
      'ci_repair_exhausted',
      'm1',
      undefined,
      `gF2\n${out.ciRepairExhausted?.command}\n${out.ciRepairExhausted?.reason}`,
    );
    expect(copy.sentence).toContain('Failing: npm ci && npx tsc --noEmit && npm test.');
    expect(copy.fix).toContain('`ethos missions show m1`');
  });

  it('a red commit with no CI output attached still gets a fix item that says so', async () => {
    const r = rig({ log: '' });
    await r.land();
    expect(r.fixes()[0]?.bodyMd).toContain('(the CI output was not attached to the commit)');
  });
});

describe('standard mode keeps the owner message', () => {
  it('a red CI is the ci_red note and counts toward ci_not_green_repeated; no fix item', async () => {
    const r = rig({ yolo: false });
    const out = await r.land();
    expect(out.ciNotGreen).toBe(true);
    expect(r.fixes()).toEqual([]);
    expect(r.events.some((e) => e.refId === 'land:g1:ci_red')).toBe(true);
  });
});

describe('ciFailureOf', () => {
  it('takes the command line, picks the cause, redacts secrets and bounds the output', () => {
    const key = `sk-ant-api03-${'x'.repeat(40)}`;
    const f = ciFailureOf(`${NPM_LOG}\nnpm error token ${key}\n${'filler line\n'.repeat(2000)}`);
    expect(f.command).toBe('npm ci && npx tsc --noEmit && npm test');
    expect(f.reason).toMatch(/^`npm ci` can only install packages/);
    expect(f.tail).not.toContain(key);
    expect(f.tail.length).toBeLessThanOrEqual(6_000);
    // The head (the cause) survives the cut.
    expect(f.tail).toContain('argon2@0.45.2');
  });

  it('an empty note is "not attached" with no tail', () => {
    expect(ciFailureOf('')).toEqual({
      tail: '',
      reason: 'the CI output was not attached to the commit',
    });
  });
});
