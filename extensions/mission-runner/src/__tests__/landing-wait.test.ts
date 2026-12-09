// Audit finding 1 and 6: a code item never starts on a main that lacks an earlier item's checked commit, and a
// done item whose commit is not merged reads `landing`, not done. The lander marks a commit once it is on the
// default branch (`commit_landed`, `landedRef`); the bridge's `landing` wait (`startWaitOf`) and the work row
// (`goalPhaseOf`) read that marker. A CI fix item the mission wrote builds ON the unlanded commit, so it starts.
// Enforcers: `startWaitOf` (act/start-wait.ts), `MissionLander.#landed` (act/land.ts), `goalPhaseOf`
// (tell/goal-phase.ts), `waitingEarlierCopy` (tell/wait-copy.ts).

import type { MissionCharter } from '@ethosagent/types';
import { afterEach, describe, expect, it } from 'vitest';
import { type LandPort, MissionLander } from '../act/land';
import { COMMIT_LANDED, landedGoals, landedRef } from '../act/landed';
import { blockedCopy } from '../tell/blocked';
import { goalPhaseOf } from '../tell/goal-phase';
import { briefPort, CHARTER, goalPort, hostSetup } from './bridge-fixtures';

type Host = ReturnType<typeof hostSetup>;
const hosts: Host[] = [];
afterEach(() => {
  for (const h of hosts.splice(0)) h.store.close();
});

const SHA = 'c'.repeat(40);
const GIT: MissionCharter = { ...CHARTER, grant: { ...CHARTER.grant, git: { remote: '/r.git' } } };
type Work = { status?: string; verificationLevel?: string | null; verifiedSha?: string | null };
const VERIFIED: Work = { status: 'completed', verificationLevel: 'verified', verifiedSha: SHA };

function rig(work: Work = VERIFIED, mode: 'standard' | 'yolo' = 'standard') {
  const goals = goalPort();
  const h = hostSetup({
    briefs: briefPort([]).port,
    goals: goals.port,
    level: 2,
    mode,
    over: { goalWorkOf: () => work, hasBox: async () => true } as never,
  });
  hosts.push(h);
  const add = (id: string, rank: number, state: 'adopted' | 'done', goalId: string | null) => {
    h.store.insertBacklogItem({
      id,
      missionId: 'm1',
      versionId: 'v0',
      sourceKind: 'plan',
      title: `Title ${id}`,
      bodyMd: 'x',
      kind: 'code',
      rank,
    });
    h.store.setBacklogState(id, state, undefined, goalId);
  };
  add('i1', 1, 'done', 'g-old');
  add('i2', 2, 'adopted', null);
  const mark = (goalId: string) =>
    h.audit.append({
      missionId: 'm1',
      kind: 'fyi',
      actor: 'system',
      refStore: 'missions',
      refId: landedRef(goalId),
      payload: { code: COMMIT_LANDED, goal_id: goalId },
    });
  const ciFix = (id: string, rank: number) => {
    add(id, rank, 'adopted', null);
    h.audit.append({
      missionId: 'm1',
      kind: 'backlog_item',
      actor: 'system',
      refStore: 'missions',
      refId: id,
      payload: { backlogItemId: id, role: 'ci_fix', item_id: 'i1', root: 'i1', round: 1 },
    });
  };
  return { h, goals, mark, ciFix, run: (c: MissionCharter = GIT) => h.bridge.run(h.mission(), c) };
}

describe('the landing wait: no code item starts before the earlier checked commit is merged', () => {
  it('waits while the earlier verified commit is not on main, then starts once it is', async () => {
    const r = rig();
    const out = await r.run();
    expect(out.goals).toEqual([]);
    expect(out.startBlocked).toMatchObject({
      code: 'waiting_earlier_item',
      itemId: 'i2',
      earlierTitle: 'Title i1',
      earlierWhy: 'landing',
    });
    r.mark('g-old');
    expect((await r.run()).goals).toHaveLength(1);
  });

  it('never waits for a landing without a git grant: nothing would ever land', async () => {
    const r = rig();
    const out = await r.run(CHARTER);
    expect(out.startBlocked).toBeUndefined();
    expect(out.goals).toHaveLength(1);
  });

  it('a CI fix item builds on the red commit, so it starts; a later item says CI is being fixed', async () => {
    const r = rig(VERIFIED, 'yolo');
    r.ciFix('cifix-1', 1.5);
    const out = await r.run();
    expect(out.goals.map((g) => g.itemId)).toEqual(['cifix-1']);
    expect(out.startBlocked).toMatchObject({ itemId: 'i2', earlierWhy: 'ci_fixing' });
  });

  it('an earlier goal with no checked commit (verified_host) is no landing wait', async () => {
    const r = rig({ status: 'completed', verificationLevel: 'verified_host', verifiedSha: null });
    expect((await r.run()).goals).toHaveLength(1);
  });

  it('the waiting copy asks the owner for nothing: the mission lands or fixes it', () => {
    for (const why of ['landing', 'ci_fixing']) {
      const c = blockedCopy('waiting_earlier_item', 'm1', undefined, `B\nA\n${why}`);
      expect(c.fix).toMatch(/^Nothing to do/);
    }
    const yolo = blockedCopy('waiting_earlier_item', 'm1', undefined, 'B\nA\napproval', true);
    expect(yolo.fix).toMatch(/^Nothing to do/);
    expect(yolo.fix).not.toContain('Goals page');
  });

  it('under YOLO a seed wait asks nothing; a seed stop says why it is a real stop (findings 10, 13)', () => {
    const detail = 'B\n/work\norigin\nsrc/a.ts';
    expect(blockedCopy('seed_waiting', 'm1', undefined, detail, true).fix).toMatch(
      /^Nothing to do: the mission moves a failed goal's leftover files/,
    );
    expect(blockedCopy('seed_waiting', 'm1', undefined, detail, false).fix).toMatch(/^Move those/);
    const item = { id: 'plan-b', title: 'B', times: 6, error: 'seed_folder_diverged: src/a.ts' };
    const stop = blockedCopy('seed_parked', 'm1', item, undefined, true);
    expect(stop.sentence).toContain('changes the mission did not make (src/a.ts)');
    expect(stop.fix).toMatch(/^This is a stop, not a wait/);
  });
});

describe('the lander marks a commit once it is on the default branch', () => {
  function lander(onDefault: boolean) {
    const events: Array<{ kind: string; refId: string; payload: Record<string, unknown> }> = [];
    const port: LandPort = {
      remoteOf: async () => '/r.git',
      onDefault: async () => onDefault,
      call: async () => ({ ok: true }),
    };
    const l = new MissionLander({
      view: {
        getMission: () => null,
        listBacklog: () =>
          [{ id: 'i1', state: 'done', goalId: 'g1', rank: 1, sourceKind: 'plan' }] as never,
        hasEvent: (_m, kind, refId) => events.some((e) => e.kind === kind && e.refId === refId),
      },
      goals: { get: () => ({ verificationLevel: 'verified', verifiedSha: SHA }) },
      audit: { append: (e: never) => events.push(e) as never },
      port,
    });
    return { events, land: () => l.landVerified({ id: 'm1', level: 2 }) };
  }

  it.each([
    ['after its own merge', false],
    ['when it finds the commit already there', true],
  ])('%s, once per goal', async (_name, already) => {
    const r = lander(already);
    await r.land();
    await r.land();
    const marks = r.events.filter((e) => e.refId === landedRef('g1'));
    expect(marks).toHaveLength(1);
    expect(marks[0]?.payload).toMatchObject({ code: COMMIT_LANDED, goal_id: 'g1', sha: SHA });
    expect(
      landedGoals(r.events.map((e) => ({ ...e, payloadJson: JSON.stringify(e.payload) })) as never),
    ).toEqual(new Set(['g1']));
  });
});

describe('a done item that is not merged reads landing (audit finding 6)', () => {
  const item = { id: 'i1', state: 'done' as const, goalId: 'g1', sourceKind: 'plan' as const };
  const goal = {
    status: 'completed' as const,
    verificationLevel: 'verified' as const,
    verifiedSha: SHA,
  };
  const fixEvent = {
    kind: 'backlog_item',
    refId: 'cifix-1',
    payloadJson: JSON.stringify({ role: 'ci_fix', item_id: 'i1', root: 'i1' }),
  } as never;

  it('landing while unmerged, CI failed fixing while its fix runs, done once marked or when nothing lands', () => {
    const landing = { lands: true, landed: new Set<string>(), backlog: [] };
    expect(goalPhaseOf(item, goal, null, [], landing)).toMatchObject({ phase: 'landing' });
    const fixing = { ...landing, backlog: [{ id: 'cifix-1', state: 'in_goal' as const }] };
    expect(goalPhaseOf(item, goal, null, [fixEvent], fixing)).toEqual({
      phase: 'landing',
      reason: 'CI failed, fixing',
    });
    expect(goalPhaseOf(item, goal, null, [], { ...landing, landed: new Set(['g1']) })).toEqual({
      phase: 'done',
    });
    expect(goalPhaseOf(item, goal, null, [], { ...landing, lands: false })).toEqual({
      phase: 'done',
    });
  });
});
