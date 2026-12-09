// Task 2.4b: a level 1 mission with a local posture is refused at transition (activate and resume)
// and paused at the tick. Enforcer: composeMissions.transition and MissionRunner.tick, both over
// assertMissionPosture (extensions/mission-runner/src/act/posture.ts).

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { MissionPosturePorts } from '@ethosagent/mission-runner';
import { FsStorage } from '@ethosagent/storage-fs';
import type { Logger } from '@ethosagent/types';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type ComposeMissionsDeps, composeMissions } from '../compose-missions';
import { DisposerStack } from '../disposer-stack';
import { createLazyInitiativeStore, type LazyInitiativeStore } from '../initiatives';

let home: string;
let dataDir: string;
let lazy: LazyInitiativeStore;
const stacks: DisposerStack[] = [];

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'ethos-compose-posture-'));
  dataDir = join(home, '.ethos');
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(
    join(dataDir, 'constitution.yaml'),
    'missions:\n  enabled: true\n  maxLevel: 4\n  allowYolo: true\n',
  );
  lazy = createLazyInitiativeStore({ storage: new FsStorage(), dataDir });
});
afterEach(async () => {
  for (const d of stacks.splice(0)) await d.dispose();
  lazy.close();
  rmSync(home, { recursive: true, force: true });
});

const endsOn = new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10);
const charter = (id: string, workspace = 'provider: e2b'): string =>
  [
    `id: ${id}`,
    `title: Mission ${id}`,
    'personality: engineer',
    'outcome: Ship the thing people use',
    'level: 1',
    'mode: standard',
    'versions:',
    '  - id: v0',
    '    done_when: it works',
    'grant: {}',
    `workspace: { ${workspace} }`,
    `stop: { ends_on: ${endsOn} }`,
    '',
  ].join('\n');

const log = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
} as unknown as Logger;

function build(over: Partial<ComposeMissionsDeps> = {}) {
  const stack = new DisposerStack();
  stacks.push(stack);
  return composeMissions({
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
    ...over,
  });
}

const ports = (inBox: boolean | null): MissionPosturePorts => ({
  defaultSandboxProvider: async () => undefined,
  toolsInSandbox: async () => inBox,
});

async function saved(rt: ReturnType<typeof build>, id = 'm1', workspace?: string) {
  const res = await rt.save({ yaml: charter(id, workspace), actor: { id: 'cli' } });
  if (!res.ok) throw new Error(`save failed: ${res.code} ${res.message}`);
  return res;
}
async function stateOf(rt: ReturnType<typeof build>, id = 'm1') {
  return (await rt.open()).view.getMission(id)?.state;
}

describe('composeMissions: sandbox posture at level 1', () => {
  it('activation passes with the personality tools in the box', async () => {
    const rt = build({ posture: ports(true) });
    const res = await saved(rt);
    await rt.transition('m1', { state: 'active', expectedCharterSha256: res.charterSha256 }, 'cli');
    expect(await stateOf(rt)).toBe('active');
  });

  it('activation with a local posture is refused and the mission stays a draft', async () => {
    const rt = build({ posture: ports(false) });
    const res = await saved(rt);
    await expect(
      rt.transition('m1', { state: 'active', expectedCharterSha256: res.charterSha256 }, 'cli'),
    ).rejects.toThrow(/posture_local/);
    expect(await stateOf(rt)).toBe('draft');
  });

  it('with no posture ports wired, activation fails closed', async () => {
    const rt = build();
    const res = await saved(rt);
    await expect(
      rt.transition('m1', { state: 'active', expectedCharterSha256: res.charterSha256 }, 'cli'),
    ).rejects.toThrow(/posture_unchecked/);
  });

  it('resume with a local posture is refused and the mission stays paused', async () => {
    let inBox = true;
    const rt = build({
      posture: { defaultSandboxProvider: async () => undefined, toolsInSandbox: async () => inBox },
    });
    const res = await saved(rt);
    await rt.transition('m1', { state: 'active', expectedCharterSha256: res.charterSha256 }, 'cli');
    await rt.transition(
      'm1',
      { state: 'paused', pausedReason: { code: 'owner_paused', message: 'p' } },
      'cli',
    );
    inBox = false;
    await expect(rt.transition('m1', { state: 'active' }, 'cli')).rejects.toThrow(/posture_local/);
    expect(await stateOf(rt)).toBe('paused');
  });

  it('the tick pauses an active mission whose posture turned local', async () => {
    let inBox = true;
    const rt = build({
      posture: { defaultSandboxProvider: async () => undefined, toolsInSandbox: async () => inBox },
    });
    const res = await saved(rt);
    await rt.transition('m1', { state: 'active', expectedCharterSha256: res.charterSha256 }, 'cli');
    inBox = false;
    const tick = await rt.tick();
    expect(tick.result?.missions[0]).toMatchObject({
      id: 'm1',
      outcome: 'paused_charter',
      code: 'posture_local',
    });
    const view = (await rt.open()).view;
    expect(view.getMission('m1')).toMatchObject({ state: 'paused' });
    expect(view.getMission('m1')?.pausedReason).toContain('posture_local');
  });

  it('a level 1 charter naming the local provider is refused at save', async () => {
    const rt = build({ posture: ports(true) });
    const res = await rt.save({ yaml: charter('m2', 'provider: local'), actor: { id: 'cli' } });
    expect(res).toMatchObject({ ok: false, code: 'posture_local' });
  });
});

describe('composeMissions: coding agent registry', () => {
  it('save refuses an unregistered runner; activation and the tick re-check it', async () => {
    const known = new Set(['claude']);
    const rt = build({ posture: ports(true), codingAgents: { has: (n) => known.has(n) } });
    const bad = await rt.save({
      yaml: charter('m3', 'provider: e2b, coding_agent: codex'),
      actor: { id: 'cli' },
    });
    expect(bad).toMatchObject({ ok: false, code: 'coding_agent_unknown' });

    const res = await saved(rt);
    await rt.transition('m1', { state: 'active', expectedCharterSha256: res.charterSha256 }, 'cli');
    known.delete('claude');
    const tick = await rt.tick();
    expect(tick.result?.missions[0]).toMatchObject({
      outcome: 'paused_charter',
      code: 'coding_agent_unknown',
    });
    await expect(rt.transition('m1', { state: 'active' }, 'cli')).rejects.toThrow(
      /coding_agent_unknown/,
    );
  });
});
