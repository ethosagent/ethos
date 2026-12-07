// Task 5.2: the L4 gate for `repo_create` / `service_create`, and the initiative opener.
// L4 is exercised through `decideMissionCall` with a guard stub that reports level 4: the real
// `MAX_AVAILABLE_LEVEL` (1, charter.ts) is an owner decision and is not raised here; the cap is
// the guard's, and the seam it uses is `maxAvailableLevel` (mission-act-guard.test.ts).
import {
  type DecideMissionCallDeps,
  decideMissionCall,
  grantCovers,
} from '@ethosagent/mission-runner';
import type { InitiativeConfigPort, MissionGrant, MissionLevel } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { MISSION_TOOL_META, openMissionInitiative } from '../mission-act-wiring';

const decide = (grant: MissionGrant, level: MissionLevel, toolName: string, args: unknown) => {
  const deps: DecideMissionCallDeps = {
    sessionMission: () => 'm1',
    guard: {
      check: async () =>
        ({
          ok: true,
          mission: { level },
          charter: { grant },
        }) as never,
    },
    meta: MISSION_TOOL_META,
  };
  return decideMissionCall(deps, { sessionId: 's', toolName, args });
};

const gh = { org: 'acme', repos: ['habit-*'] };
const base: MissionGrant = { github: gh, services: ['postgres-*'] };
const withCreate: MissionGrant = { ...base, github: { ...gh, create: true } };

describe('repo_create gate', () => {
  const args = { repo: 'acme/habit-a' };
  it('is allowed only with grant.github.create: true', async () => {
    expect(await decide(withCreate, 4, 'repo_create', args)).toMatchObject({
      verdict: 'allow',
      class: 'repo_create',
      target: 'github:acme/habit-a',
    });
    expect(await decide(base, 4, 'repo_create', args)).toMatchObject({
      verdict: 'refuse',
      code: 'out_of_grant',
    });
    const off: MissionGrant = { ...base, github: { ...gh, create: false } };
    expect(await decide(off, 4, 'repo_create', args)).toMatchObject({
      verdict: 'refuse',
      code: 'out_of_grant',
    });
  });
  it('is above_level below 4 even with create: true', async () => {
    expect(await decide(withCreate, 3, 'repo_create', args)).toMatchObject({
      code: 'above_level',
    });
  });
  it('a repo outside the granted globs is out_of_grant', async () => {
    expect(await decide(withCreate, 4, 'repo_create', { repo: 'acme/other' })).toMatchObject({
      code: 'out_of_grant',
    });
  });
});

describe('service_create gate', () => {
  it('needs a granted service name at level 4', async () => {
    expect(await decide(base, 4, 'service_create', { name: 'postgres-neon' })).toMatchObject({
      verdict: 'allow',
    });
    expect(await decide(base, 4, 'service_create', { name: 'redis' })).toMatchObject({
      code: 'out_of_grant',
    });
    expect(await decide(base, 3, 'service_create', { name: 'postgres-neon' })).toMatchObject({
      code: 'above_level',
    });
  });

  it('irreversible spend stays within the hardline_allowed caps', async () => {
    const g: MissionGrant = { ...base, hardline_allowed: [{ class: 'payment', max_usd: 10 }] };
    const paid = (usd: number) => decide(g, 4, 'service_create', { name: 'postgres-neon', usd });
    expect(await paid(10)).toMatchObject({ verdict: 'allow' });
    expect(await paid(10.01)).toMatchObject({ verdict: 'refuse', code: 'over_cap' });
    // A paid service with no payment class named at all is refused.
    expect(
      await decide(base, 4, 'service_create', { name: 'postgres-neon', usd: 1 }),
    ).toMatchObject({ verdict: 'refuse', code: 'irreversible_not_granted' });
    // A free service needs no hardline entry.
    expect(
      await decide(base, 4, 'service_create', { name: 'postgres-neon', usd: 0 }),
    ).toMatchObject({ verdict: 'allow' });
  });

  it('grantCovers: a paid service_create is judged by the payment cap', () => {
    const g: MissionGrant = { ...base, hardline_allowed: [{ class: 'payment', max_usd: 5 }] };
    const call = (usd: number) =>
      grantCovers(g, 4, { class: 'service_create', target: 'service:postgres-neon', usd });
    expect(call(5)).toEqual({ ok: true });
    expect(call(6)).toEqual({ ok: false, code: 'over_cap' });
  });
});

describe('openMissionInitiative', () => {
  const draft = { id: 'habit-watch', title: 'watch habit apps' };
  function fakeConfig(result: Awaited<ReturnType<InitiativeConfigPort['save']>>) {
    const saves: Parameters<InitiativeConfigPort['save']>[0][] = [];
    const config: InitiativeConfigPort = {
      async save(input) {
        saves.push(input);
        return result;
      },
    };
    return { config, saves };
  }

  it('opens through InitiativeConfigService.save (op create, runner, agent origin), then links', async () => {
    const f = fakeConfig({ ok: true, id: 'habit-watch', version: 1, clamps: [], guidance: [] });
    const linked: Array<[string, string]> = [];
    const out = await openMissionInitiative(
      { config: f.config, link: (iid, mid) => void linked.push([iid, mid]) },
      { missionId: 'm1', personalityId: 'open', sessionId: 's1', draft },
    );
    expect(out).toEqual({ ok: true, id: 'habit-watch' });
    expect(f.saves).toHaveLength(1);
    expect(f.saves[0]).toMatchObject({
      personalityId: 'open',
      op: 'create',
      confirmedBy: 'runner',
      sessionId: 's1',
      draft: { id: 'habit-watch', origin: 'agent' },
    });
    expect(linked).toEqual([['habit-watch', 'm1']]);
  });

  it('a service refusal is passed back and nothing is linked', async () => {
    const f = fakeConfig({
      ok: false,
      error: 'initiative "habit-watch" already exists; use update',
    });
    const linked: string[] = [];
    const out = await openMissionInitiative(
      { config: f.config, link: (iid) => void linked.push(iid) },
      { missionId: 'm1', personalityId: 'open', sessionId: 's1', draft },
    );
    expect(out).toMatchObject({ ok: false });
    expect(linked).toEqual([]);
  });

  it('takes no storage: its only write path is the config port', () => {
    // The deps type has `config` and `link` only; a caller cannot hand it a Storage.
    expect(openMissionInitiative.length).toBe(2);
  });
});
