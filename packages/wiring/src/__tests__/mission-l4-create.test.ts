// Task 5.2: the L4 gate for `repo_create` / `service_create`, and the initiative opener.
// L4 is exercised through `decideMissionCall` with a guard stub that reports level 4: the real
// `MAX_AVAILABLE_LEVEL` (3, charter.ts) keeps level 4 refused, so the seam raises it here; the cap is
// the guard's, and the seam it uses is `maxAvailableLevel` (mission-act-guard.test.ts).
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type DecideMissionCallDeps,
  decideMissionCall,
  grantCovers,
} from '@ethosagent/mission-runner';
import { FsStorage } from '@ethosagent/storage-fs';
import type { InitiativeConfigPort, Logger, MissionGrant, MissionLevel } from '@ethosagent/types';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { composeMissions } from '../compose-missions';
import { DisposerStack } from '../disposer-stack';
import { createLazyInitiativeStore, type LazyInitiativeStore } from '../initiatives';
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
    expect(
      await decide(base, 4, 'service_create', { name: 'postgres-neon', usd: 0 }),
    ).toMatchObject({ verdict: 'allow' });
    expect(await decide(base, 4, 'service_create', { name: 'redis', usd: 0 })).toMatchObject({
      code: 'out_of_grant',
    });
    expect(
      await decide(base, 3, 'service_create', { name: 'postgres-neon', usd: 0 }),
    ).toMatchObject({ code: 'above_level' });
  });

  it('a call with no usd is refused, so the payment cap cannot be dodged by omitting it', async () => {
    const g: MissionGrant = { ...base, hardline_allowed: [{ class: 'payment', max_usd: 1 }] };
    expect(await decide(g, 4, 'service_create', { name: 'postgres-neon' })).toMatchObject({
      verdict: 'refuse',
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
  const missionOf =
    (level: number, initiatives: string[] | undefined) => async (_missionId: string) => ({
      level,
      ...(initiatives !== undefined ? { initiatives } : {}),
    });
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
      {
        config: f.config,
        mission: missionOf(4, ['habit-watch']),
        link: (iid, mid) => void linked.push([iid, mid]),
      },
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
      {
        config: f.config,
        mission: missionOf(4, ['habit-watch']),
        link: (iid) => void linked.push(iid),
      },
      { missionId: 'm1', personalityId: 'open', sessionId: 's1', draft },
    );
    expect(out).toMatchObject({ ok: false });
    expect(linked).toEqual([]);
  });

  it('refuses unless the mission is level 4 and its charter lists the initiative; saves nothing', async () => {
    const f = fakeConfig({ ok: true, id: 'habit-watch', version: 1, clamps: [], guidance: [] });
    const run = (mission: Parameters<typeof openMissionInitiative>[0]['mission']) =>
      openMissionInitiative(
        { config: f.config, mission, link: () => {} },
        { missionId: 'm1', personalityId: 'open', sessionId: 's1', draft },
      );
    expect(await run(missionOf(3, ['habit-watch']))).toMatchObject({
      ok: false,
      error: expect.stringContaining('level 4'),
    });
    expect(await run(missionOf(4, ['other']))).toMatchObject({
      ok: false,
      error: expect.stringContaining('initiatives'),
    });
    expect(await run(missionOf(4, undefined))).toMatchObject({ ok: false });
    expect(await run(async () => null)).toMatchObject({ ok: false });
    expect(await run(missionOf(4, ['habit-watch']))).toMatchObject({ ok: true });
    expect(f.saves).toHaveLength(1); // only the allowed call reached the service
  });

  it('a link failure after the save is reported with the orphaned initiative id', async () => {
    const f = fakeConfig({ ok: true, id: 'habit-watch', version: 1, clamps: [], guidance: [] });
    const out = await openMissionInitiative(
      {
        config: f.config,
        mission: missionOf(4, ['habit-watch']),
        link: () => {
          throw new Error('db locked');
        },
      },
      { missionId: 'm1', personalityId: 'open', sessionId: 's1', draft },
    );
    expect(out).toMatchObject({
      ok: false,
      orphanId: 'habit-watch',
      error: expect.stringContaining('not linked'),
    });
  });

  it('takes no storage: its only write path is the config port', () => {
    // The deps type has `config` and `link` only; a caller cannot hand it a Storage.
    expect(openMissionInitiative.length).toBe(2);
  });
});

// The real path: `composeMissions` builds the guard (`buildActParts` -> `MissionActGuard`) with the
// `maxAvailableLevel: 4` seam, over a real saved level-4 charter; the gate is `rt.act.gate`.
describe('repo_create through the real guard (maxAvailableLevel: 4 seam)', () => {
  let home: string;
  let dataDir: string;
  let lazy: LazyInitiativeStore;
  const stacks: DisposerStack[] = [];
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'ethos-l4-create-'));
    dataDir = join(home, '.ethos');
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(
      join(dataDir, 'constitution.yaml'),
      'missions:\n  enabled: true\n  maxLevel: 4\n  allowYolo: true\n  maxUsdPerDay: 20\n',
    );
    lazy = createLazyInitiativeStore({ storage: new FsStorage(), dataDir });
  });
  afterEach(async () => {
    for (const s of stacks.splice(0)) await s.dispose();
    lazy.close();
    rmSync(home, { recursive: true, force: true });
  });

  const endsOn = new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10);
  const charter = (id: string, level: number): string =>
    [
      `id: ${id}`,
      `title: Mission ${id}`,
      'personality: engineer',
      'outcome: Ship the thing people use',
      `level: ${level}`,
      'mode: standard',
      'versions:',
      '  - id: v0',
      '    done_when: it works',
      'grant: { github: { org: acme, repos: ["habit-*"], create: true } }',
      'workspace: { provider: e2b }',
      `stop: { ends_on: ${endsOn} }`,
      '',
    ].join('\n');
  const log = { debug() {}, info() {}, warn() {}, error() {} } as unknown as Logger;

  async function gateFor(level: number) {
    const stack = new DisposerStack();
    stacks.push(stack);
    const rt = composeMissions({
      storage: new FsStorage(),
      dataDir,
      log,
      personalities: { get: (id) => (id === 'engineer' ? { id } : undefined) },
      initiatives: lazy,
      goalStore: {
        create: (i) => ({ id: `goal-${i.title}` }),
        list: () => [],
        get: () => null,
        getEvents: () => [],
        listReviews: () => [],
        getAttempts: () => [],
        getLock: () => null,
      },
      disposers: stack,
      maxAvailableLevel: 4,
      sessionKeyOf: async (sid) => sid,
      posture: { defaultSandboxProvider: async () => undefined, toolsInSandbox: async () => true },
    });
    const res = await rt.save({ yaml: charter('m1', level), actor: { id: 'cli' } });
    if (!res.ok) throw new Error(`save failed: ${res.code} ${res.message}`);
    await rt.transition('m1', { state: 'active', expectedCharterSha256: res.charterSha256 }, 'cli');
    return (toolName: string, args: unknown) =>
      rt.act.gate({ sessionId: 'mission:m1', toolCallId: 'c1', toolName, args });
  }

  it('a level-4 charter with github.create may repo_create a granted repo', async () => {
    const gate = await gateFor(4);
    expect(await gate('repo_create', { repo: 'acme/habit-a' })).toEqual({});
    expect(await gate('repo_create', { repo: 'acme/other' })).toMatchObject({
      error: expect.stringContaining('out_of_grant'),
    });
  });

  it('a level-3 charter is above_level for repo_create', async () => {
    const gate = await gateFor(3);
    expect(await gate('repo_create', { repo: 'acme/habit-a' })).toMatchObject({
      error: expect.stringContaining('above_level'),
    });
  });
});
