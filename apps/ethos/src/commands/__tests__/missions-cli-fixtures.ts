// Shared setup of the `ethos missions` tests (missions-cli*.test.ts): a real standalone runtime and
// ledger in a temp dir, with fakes only for the host (docker, the claude binary, ports). Importing
// this module registers its beforeEach/afterEach on the importing test file. `home`, `dataDir`,
// `standalone` and `env` are live bindings, reassigned per test.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FsStorage, InMemorySecretsResolver } from '@ethosagent/storage-fs';
import { EthosError, type PersonalityConfig } from '@ethosagent/types';
import {
  createMissionEnvironment,
  createStandaloneMissions,
  type MissionEnvironment,
  type StandaloneMissions,
} from '@ethosagent/wiring';
import { afterEach, beforeEach, expect } from 'vitest';
import { runMissionsCommand } from '../missions';

const PERSONALITIES: Record<string, Partial<PersonalityConfig>> = {
  engineer: { id: 'engineer', name: 'Engineer', model: 'claude-opus-4', provider: 'anthropic' },
};
const endsOn = new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10);
export const charter = (id = 'habit-coach', extra = ''): string => `id: ${id}
title: Habit Coach
personality: engineer
outcome: A habit-coaching app people pay for
level: 0
mode: standard
versions: [{ id: v0, done_when: sign-up works }]
grant: {}
stop: { ends_on: ${endsOn} }
${extra}`;

export let home: string;
export let dataDir: string;
export let standalone: StandaloneMissions;
export let env: MissionEnvironment;
export const storage = new FsStorage();

export function build(over: Partial<Parameters<typeof createMissionEnvironment>[0]> = {}) {
  env = createMissionEnvironment({
    personalities: { get: (id) => PERSONALITIES[id] as PersonalityConfig | undefined },
    config: async () => ({ provider: 'anthropic', model: 'claude-sonnet-4', apiKey: 'sk-test' }),
    secrets: new InMemorySecretsResolver(),
    dockerInfo: async () => ({ ok: true }),
    claudeAvailable: async () => true,
    portFree: async () => true,
    ...over,
  });
  standalone = createStandaloneMissions({
    storage,
    dataDir,
    personalities: { get: (id) => PERSONALITIES[id] as PersonalityConfig | undefined },
    writeLockWaitMs: 50,
  });
}

export const run = (...args: string[]) =>
  runMissionsCommand(args, { missions: standalone.missions, storage, dataDir, env });
/** The same command started from an agent's shell (`tools-terminal` sets ETHOS_AGENT_SHELL=1). */
export const runAgent = (...args: string[]) =>
  runMissionsCommand(args, {
    missions: standalone.missions,
    storage,
    dataDir,
    env,
    shellEnv: { ETHOS_AGENT_SHELL: '1' },
  });

export async function seed(id = 'habit-coach'): Promise<void> {
  const saved = await standalone.missions.save({ yaml: charter(id), actor: { id: 'cli' } });
  expect(saved.ok, JSON.stringify(saved)).toBe(true);
}

/** A draft is activated by the owner on the charter they reviewed (Task 1.10 owns that verb). */
export async function activate(id = 'habit-coach'): Promise<void> {
  const { view } = await standalone.missions.open();
  const sha = view.getMission(id)?.charterSha256;
  await standalone.missions.transition(
    id,
    { state: 'active', expectedCharterSha256: sha as string },
    'cli',
  );
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'ethos-missions-cli-'));
  dataDir = join(home, '.ethos');
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(
    join(dataDir, 'constitution.yaml'),
    'missions:\n  enabled: true\n  maxLevel: 4\n  allowYolo: true\n  maxUsdPerDay: 50\n',
  );
  build();
});
afterEach(async () => {
  await standalone.dispose();
  rmSync(home, { recursive: true, force: true });
});

export async function errorOf(p: Promise<unknown>): Promise<EthosError> {
  try {
    await p;
  } catch (err) {
    if (err instanceof EthosError) return err;
    throw err;
  }
  throw new Error('expected the command to throw');
}
