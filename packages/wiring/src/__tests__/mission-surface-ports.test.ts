// Task 2.5 review F5: a standalone surface (the CLI, the web fallback) passes the loaded config, so
// a level 1 mission can activate there with the posture and the coding agent checked against it.
// Without the config the surface fails closed (`posture_unchecked`), as before.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FsStorage } from '@ethosagent/storage-fs';
import type { PersonalityConfig } from '@ethosagent/types';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createStandaloneMissions, type StandaloneMissions } from '../mission-surface';

let home: string;
let dataDir: string;
const open: StandaloneMissions[] = [];

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'ethos-surface-ports-'));
  dataDir = join(home, '.ethos');
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(
    join(dataDir, 'constitution.yaml'),
    'missions:\n  enabled: true\n  maxLevel: 4\n  maxUsdPerDay: 20\n',
  );
});
afterEach(async () => {
  for (const s of open.splice(0)) await s.dispose();
  rmSync(home, { recursive: true, force: true });
});

const endsOn = new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10);
const charter = (agent: string): string =>
  [
    'id: m1',
    'title: Mission m1',
    'personality: engineer',
    'outcome: Ship the thing people use',
    'level: 1',
    'mode: standard',
    'versions:',
    '  - id: v0',
    '    done_when: it works',
    'grant: {}',
    `workspace: { provider: e2b, coding_agent: ${agent} }`,
    `stop: { ends_on: ${endsOn} }`,
    '',
  ].join('\n');

const ENGINEER = { id: 'engineer', toolset: ['terminal'] } as unknown as PersonalityConfig;
const CONFIG = {
  executionSandbox: { remote: 'sandbox', provider: 'e2b', for: { engineer: 'e2b' } },
  background: { acp: { agents: { claude: { command: 'claude' } } } },
} as never;

async function activate(config: unknown, agent = 'claude') {
  const standalone = createStandaloneMissions({
    storage: new FsStorage(),
    dataDir,
    personalities: { get: (id) => (id === 'engineer' ? ENGINEER : undefined) },
    ...(config === undefined ? {} : { config: config as never }),
  });
  open.push(standalone);
  const res = await standalone.missions.save({ yaml: charter(agent), actor: { id: 'cli' } });
  if (!res.ok) throw new Error(`save failed: ${res.code} ${res.message}`);
  return standalone.missions.transition(
    'm1',
    { state: 'active', expectedCharterSha256: res.charterSha256 },
    'cli',
  );
}

describe('createStandaloneMissions with the loaded config', () => {
  it('without the config, a level 1 mission cannot activate (fail closed)', async () => {
    await expect(activate(undefined)).rejects.toThrow(/posture_unchecked/);
  });

  it('with the config, the posture and the coding agent are checked against it and pass', async () => {
    const moved = await activate(CONFIG);
    expect(moved?.state).toBe('active');
  });

  it('a coding agent the config does not register is refused', async () => {
    await expect(activate(CONFIG, 'codex')).rejects.toThrow(/coding_agent|runner/);
  });

  it('a config that routes the personality nowhere is refused', async () => {
    await expect(
      activate({ ...(CONFIG as object), executionSandbox: { remote: 'sandbox', for: {} } }),
    ).rejects.toThrow(/posture/);
  });
});
