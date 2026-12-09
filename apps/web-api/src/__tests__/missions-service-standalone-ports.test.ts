// Task 2.5 review F5: the web fallback runtime (no loop host) is composed with the loaded config, so
// a level 1 mission can be activated from the web with the sandbox posture and the coding agent
// checked against it. With no config it fails closed (`posture_unchecked`).

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FsStorage, InMemorySecretsResolver } from '@ethosagent/storage-fs';
import type { PersonalityConfig } from '@ethosagent/types';
import { createStandaloneMissions, DisposerStack } from '@ethosagent/wiring';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildMissionsService } from '../lib/missions-service';
import { makeStubPersonalityRegistry } from './test-helpers';

// A pass-through spy (vitest hoists it above the imports): every case still composes the real runtime.
vi.mock('@ethosagent/wiring', async (importOriginal) => {
  const real = await importOriginal<typeof import('@ethosagent/wiring')>();
  return { ...real, createStandaloneMissions: vi.fn(real.createStandaloneMissions) };
});

let dataDir: string;
const stacks: DisposerStack[] = [];
beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'ethos-web-ports-'));
  await writeFile(
    join(dataDir, 'constitution.yaml'),
    'missions:\n  enabled: true\n  maxLevel: 4\n  maxUsdPerDay: 10\n',
  );
});
afterEach(async () => {
  for (const s of stacks.splice(0)) await s.dispose();
  await rm(dataDir, { recursive: true, force: true });
});

const ENGINEER = { id: 'engineer', name: 'Engineer', toolset: ['terminal'] } as PersonalityConfig;
const CONFIG = {
  executionSandbox: { remote: 'sandbox', provider: 'e2b', for: { engineer: 'e2b' } },
  background: { acp: { agents: { claude: { command: 'claude' } } } },
} as never;
const ends = new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10);
const YAML = [
  'id: m1',
  'title: Mission m1',
  'personality: engineer',
  'outcome: Ship the thing people use',
  'level: 1',
  'mode: standard',
  'versions: [{ id: v0, done_when: works }]',
  'grant: {}',
  'workspace: { provider: e2b, coding_agent: claude }',
  `stop: { ends_on: ${ends} }`,
  '',
].join('\n');

async function activateFromWeb(config: unknown) {
  const personalities = makeStubPersonalityRegistry([ENGINEER]);
  // Seed the draft the way the CLI would (the owner confirms it from the web).
  const seed = createStandaloneMissions({ storage: new FsStorage(), dataDir, personalities });
  const saved = await seed.missions.save({ yaml: YAML, actor: { id: 'cli' } });
  await seed.dispose();
  if (!saved.ok) throw new Error(`seed failed: ${saved.code}`);
  const disposers = new DisposerStack();
  stacks.push(disposers);
  const service = buildMissionsService(
    { dataDir, personalities },
    new FsStorage(),
    new InMemorySecretsResolver(),
    disposers,
    async () => config as never,
  );
  return service.activate('m1', saved.charterSha256);
}

describe('buildMissionsService without a loop host', () => {
  it('with the loaded config, a level 1 mission activates (posture and coding agent pass)', async () => {
    const out = await activateFromWeb(CONFIG);
    expect(out.mission.state).toBe('active');
  });

  it('with no readable config it fails closed (posture_unknown)', async () => {
    await expect(activateFromWeb(null)).rejects.toThrow(/posture_(unchecked|unknown)/);
  });

  // Audit finding 8: the web fallback runtime had no host git, so a redo of an undone git_push or git_merge
  // from the web answered not_redoable ("Only a git push or a git merge can be redone"). It now gets
  // `hostGit` on the state dir, as the CLI does; mission-surface-git-ports.test.ts (wiring) pins that a
  // runtime composed with `hostGit` has the undo and redo ports.
  it('composes the standalone runtime with host git on the state dir', async () => {
    const out = await activateFromWeb(CONFIG);
    expect(out.mission.state).toBe('active');
    expect(vi.mocked(createStandaloneMissions)).toHaveBeenLastCalledWith(
      expect.objectContaining({ dataDir, hostGit: { stateDir: dataDir } }),
    );
  });
});
