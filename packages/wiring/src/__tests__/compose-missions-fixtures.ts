// Shared harness for the compose-missions*.test.ts files: a temp data dir, a lazy initiative store,
// `build` (composeMissions over fakes), a charter template. Importing this file registers the
// per-test setup and teardown on the importing file's suite; `home`, `dataDir` and `lazy` are live
// bindings reassigned before each test.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FsStorage } from '@ethosagent/storage-fs';
import type { Logger } from '@ethosagent/types';
import { afterEach, beforeEach } from 'vitest';
import {
  type ComposeMissionsDeps,
  composeMissions,
  type MissionsRuntime,
} from '../compose-missions';
import { DisposerStack } from '../disposer-stack';
import { createLazyInitiativeStore, type LazyInitiativeStore } from '../initiatives';

export let home: string;
export let dataDir: string;
export let lazy: LazyInitiativeStore;
export const disposers: DisposerStack[] = [];

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'ethos-compose-missions-'));
  dataDir = join(home, '.ethos');
  mkdirSync(dataDir, { recursive: true });
  lazy = createLazyInitiativeStore({ storage: new FsStorage(), dataDir });
});
afterEach(async () => {
  for (const d of disposers.splice(0)) await d.dispose();
  lazy.close();
  rmSync(home, { recursive: true, force: true });
});

export const setConstitution = (yaml: string) =>
  writeFileSync(join(dataDir, 'constitution.yaml'), yaml);
export const ENABLED = 'missions:\n  enabled: true\n  maxLevel: 4\n  allowYolo: true\n';
const endsOn = new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10);

export const charter = (id: string, initiatives: string[] = []): string =>
  [
    `id: ${id}`,
    `title: Mission ${id}`,
    'personality: engineer',
    'outcome: Ship the thing people use',
    'level: 0',
    'mode: standard',
    'versions:',
    '  - id: v0',
    '    done_when: it works',
    ...(initiatives.length > 0 ? [`initiatives: [${initiatives.join(', ')}]`] : []),
    'grant: {}',
    `stop: { ends_on: ${endsOn} }`,
    '',
  ].join('\n');

export function seedInitiative(id: string, personalityId = 'engineer'): void {
  lazy.store.upsertInitiative({
    id,
    personalityId,
    origin: 'human',
    parentId: null,
    state: 'active',
    configPath: `/x/${id}.yaml`,
    configHash: 'h',
    version: 1,
  });
}

function logger(): Logger & { warns: string[] } {
  const warns: string[] = [];
  return {
    warns,
    debug: () => {},
    info: () => {},
    warn: (m: string) => void warns.push(m),
    error: () => {},
  } as unknown as Logger & { warns: string[] };
}

export function build(
  over: Partial<ComposeMissionsDeps> = {},
): MissionsRuntime & { log: ReturnType<typeof logger> } {
  const log = logger();
  const stack = new DisposerStack();
  disposers.push(stack);
  const runtime = composeMissions({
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
    ...over,
  });
  return Object.assign(runtime, { log });
}

export async function savedActive(rt: MissionsRuntime, id: string, initiatives: string[] = []) {
  const res = await rt.save({ yaml: charter(id, initiatives), actor: { id: 'cli' } });
  if (!res.ok) throw new Error(`save failed: ${res.code} ${res.message}`);
  await rt.transition(id, { state: 'active', expectedCharterSha256: res.charterSha256 }, 'cli');
  return res;
}
