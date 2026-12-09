// The shared missions surface (plan missions Task 1.9): real preflight probes with fakes for the
// host, the "Runs on" ports, the constitution `missions` writer and the standalone runtime.

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeConstitutionBlock } from '@ethosagent/initiative-runner';
import { FsStorage, InMemorySecretsResolver } from '@ethosagent/storage-fs';
import type { PersonalityConfig } from '@ethosagent/types';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createMissionEnvironment,
  createStandaloneMissions,
  type MissionEnvironmentDeps,
  readMissionCharterFile,
  readMissionsSettings,
  readMissionsSettingsSha256,
  runMissionPreflight,
  saveMissionsSettings,
} from '../mission-surface';

const PERSONALITIES: Record<string, Partial<PersonalityConfig>> = {
  engineer: { id: 'engineer', name: 'Engineer', model: 'claude-opus-4', provider: 'anthropic' },
  plain: { id: 'plain', name: 'Plain' },
};

type Config = NonNullable<Awaited<ReturnType<MissionEnvironmentDeps['config']>>>;
const CONFIG: Config = {
  provider: 'anthropic',
  model: 'claude-sonnet-4',
  apiKey: 'sk-ant-test',
};

function env(over: Partial<MissionEnvironmentDeps> = {}, config: Config | null = CONFIG) {
  return createMissionEnvironment({
    personalities: { get: (id) => PERSONALITIES[id] as PersonalityConfig | undefined },
    config: async () => config,
    secrets: new InMemorySecretsResolver(),
    dockerInfo: async () => ({ ok: true }),
    claudeAvailable: async () => true,
    portFree: async () => true,
    ...over,
  });
}

let home: string;
let dataDir: string;
beforeEach(() => {
  // The real path: a workspace folder under a symlinked temp dir (/var on macOS) is refused by design.
  home = realpathSync(mkdtempSync(join(tmpdir(), 'ethos-mission-surface-')));
  dataDir = join(home, '.ethos');
  mkdirSync(dataDir, { recursive: true });
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

describe('createMissionEnvironment probes', () => {
  it('llmKeyPresent reads the personality provider, then the machine one, from the config', async () => {
    const e = env();
    expect(await e.probes.llmKeyPresent('engineer')).toBe(true);
    expect(await e.probes.llmKeyPresent('plain')).toBe(true);
    expect(
      await env({}, { provider: 'anthropic', model: 'm', apiKey: '' }).probes.llmKeyPresent(
        'plain',
      ),
    ).toBe(false);
    expect(await env({}, null).probes.llmKeyPresent('plain')).toBe(false);
  });

  it('a keyless provider (ollama) counts as no key needed', async () => {
    const e = env({}, { provider: 'ollama', model: 'llama3', apiKey: '' });
    expect(await e.probes.llmKeyPresent('plain')).toBe(true);
  });

  it('docker and sandbox: only a docker provider is probed; any other says "cannot tell"', async () => {
    const down = env({ dockerInfo: async () => ({ ok: false }) });
    expect(await down.probes.dockerRunning()).toBe(false);
    const registered = { sandboxRegistered: () => true };
    expect(
      await env({
        ...registered,
        dockerInfo: async () => ({ ok: false }),
      }).probes.sandboxReachable?.('sandbox-docker'),
    ).toBe(false);
    expect(await down.probes.sandboxReachable?.('sandbox-docker')).toBe(false);
    expect(await env(registered).probes.sandboxReachable?.('sandbox-docker')).toBe(true);
    expect(await env().probes.sandboxReachable?.('e2b')).toBeNull();
  });

  it('a docker provider that is not a registered sandbox provider is unreachable even when Docker answers', async () => {
    // `docker` is a built-in (BUILTIN_SANDBOX_PROVIDERS), so it follows the Docker ping;
    // `sandbox-docker` is none, so every box exec would be refused.
    expect(await env().probes.sandboxReachable?.('sandbox-docker')).toBe(false);
    expect(await env().probes.sandboxReachable?.('docker')).toBe(true);
    expect(
      await env({ dockerInfo: async () => ({ ok: false }) }).probes.sandboxReachable?.('docker'),
    ).toBe(false);
    expect(
      await env({ sandboxRegistered: (n) => n === 'docker' }).probes.sandboxReachable?.(
        'sandbox-docker',
      ),
    ).toBe(false);
  });

  it('coding agent: claude is the registered runner and is probed; another name is not installed', async () => {
    expect(await env().probes.codingAgentInstalled?.('claude')).toBe(true);
    expect(
      await env({ claudeAvailable: async () => false }).probes.codingAgentInstalled?.('claude'),
    ).toBe(false);
    expect(await env().probes.codingAgentInstalled?.('codex')).toBe(false);
  });

  it('coding agent: ethos is installed when the personality toolset has terminal', async () => {
    PERSONALITIES.coder = { id: 'coder', name: 'Coder', toolset: ['terminal', 'run_code'] };
    PERSONALITIES.reader = { id: 'reader', name: 'Reader', toolset: ['read_file'] };
    try {
      const e = env({ claudeAvailable: async () => false });
      expect(await e.probes.codingAgentInstalled?.('ethos', 'coder')).toBe(true);
      expect(await e.probes.codingAgentInstalled?.('ethos', 'reader')).toBe(false);
      expect(await e.probes.codingAgentInstalled?.('ethos', 'plain')).toBe(false);
      expect(await e.probes.codingAgentInstalled?.('ethos', 'nobody')).toBe(false);
      expect(await e.probes.codingAgentInstalled?.('ethos')).toBeNull();
    } finally {
      delete PERSONALITIES.coder;
      delete PERSONALITIES.reader;
    }
  });

  it('owner channel: configured adapters pass, missing ones fail, unknown platforms cannot be told', async () => {
    const withTelegram = env({}, { ...CONFIG, telegramToken: 'tg' });
    expect(await withTelegram.probes.ownerChannelConfigured?.('telegram')).toBe(true);
    expect(await withTelegram.probes.ownerChannelConfigured?.('slack')).toBe(false);
    expect(await withTelegram.probes.ownerChannelConfigured?.('whatsapp')).toBeNull();
  });

  it('machine model: the model-registry default wins over the legacy top-level model', async () => {
    const e = env(
      {},
      {
        ...CONFIG,
        provider: 'codex',
        model: 'gpt-6.2-sol',
        modelRegistry: {
          default: 'gpt-5-6-sol',
          roles: {},
          entries: {
            'gpt-5-6-sol': { alias: 'gpt-5-6-sol', provider: 'azure', modelId: 'gpt-5.6-sol' },
          },
        },
      },
    );
    expect(await e.runtime.machineModel()).toEqual({ model: 'gpt-5.6-sol', provider: 'azure' });
  });

  it('machine model: a registry default naming no entry falls back to the top-level model', async () => {
    const e = env({}, { ...CONFIG, modelRegistry: { default: 'ghost', roles: {}, entries: {} } });
    expect(await e.runtime.machineModel()).toEqual({
      model: 'claude-sonnet-4',
      provider: 'anthropic',
    });
  });

  it('judge: none when no other family is configured, the pick when one is', async () => {
    expect(await env().runtime.judge('engineer')).toBeNull();
    expect(await env().probes.hasCrossFamilyJudge('engineer')).toBe(false);
    const two = env(
      {},
      {
        ...CONFIG,
        providers: [
          { provider: 'anthropic', apiKey: 'a', model: 'claude-sonnet-4' },
          { provider: 'openai', apiKey: 'o', model: 'gpt-4o' },
        ],
      },
    );
    const judge = await two.runtime.judge('engineer');
    expect(judge?.family).toBe('openai');
    expect(await two.probes.hasCrossFamilyJudge('engineer')).toBe(true);
  });

  it('runtime ports: the machine model and sandbox come from the config', async () => {
    const e = env({}, { ...CONFIG, executionSandbox: { provider: 'e2b' } });
    expect(await e.runtime.machineModel()).toEqual({
      model: 'claude-sonnet-4',
      provider: 'anthropic',
    });
    expect(await e.runtime.defaultSandboxProvider()).toBe('e2b');
    expect(e.runtime.personality('engineer')).toMatchObject({ name: 'Engineer' });
    expect(e.runtime.personality('ghost')).toBeUndefined();
  });
});

describe('runMissionPreflight', () => {
  const endsOn = new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10);
  const yaml = `id: m1
title: M1
personality: engineer
outcome: ship it
level: 0
mode: standard
versions: [{ id: v0, done_when: works }]
grant: {}
stop: { ends_on: ${endsOn} }
`;
  it('reads the constitution fresh and runs the environment checks', async () => {
    const storage = new FsStorage();
    const constitution = join(dataDir, 'constitution.yaml');
    writeFileSync(constitution, 'missions:\n  enabled: true\n  maxLevel: 4\n  maxUsdPerDay: 10\n');
    const r1 = await runMissionPreflight({ storage, dataDir, env: env(), yaml });
    expect(r1.checks.find((c) => c.id === 'schema')?.status).toBe('pass');
    expect(r1.checks.find((c) => c.id === 'llm_key')?.status).toBe('pass');
    expect(r1.checks.find((c) => c.id === 'sandbox_provider')?.status).toBe('skipped');
    expect(r1.ok).toBe(true);
    writeFileSync(constitution, 'missions:\n  enabled: false\n');
    const r2 = await runMissionPreflight({ storage, dataDir, env: env(), yaml });
    expect(r2.checks.find((c) => c.id === 'schema')?.status).toBe('fail');
    expect(r2.ok).toBe(false);
  });
});

describe('missions settings and charter reads', () => {
  it('saves only the missions block, validated, with every other byte kept', async () => {
    const storage = new FsStorage();
    const path = join(dataDir, 'constitution.yaml');
    writeFileSync(path, '# keep\nbudget:\n  maxUsdPerSession: 5\n');
    const saved = await saveMissionsSettings(storage, dataDir, { enabled: true, maxLevel: 2 });
    expect(saved).toMatchObject({ ok: true, settings: { enabled: true, maxLevel: 2 } });
    expect(readFileSync(path, 'utf8')).toBe(
      '# keep\nbudget:\n  maxUsdPerSession: 5\nmissions:\n  enabled: true\n  maxLevel: 2\n',
    );
    expect(await readMissionsSettings(storage, dataDir)).toEqual({ enabled: true, maxLevel: 2 });
  });

  it('an unknown key or a bad value is refused and nothing is written', async () => {
    const storage = new FsStorage();
    const bad = await saveMissionsSettings(storage, dataDir, { enabled: true, allowWrites: true });
    expect(bad).toMatchObject({ ok: false, error: expect.stringContaining('allowWrites') });
    const level = await saveMissionsSettings(storage, dataDir, { maxLevel: 9 });
    expect(level.ok).toBe(false);
    expect(await storage.exists(join(dataDir, 'constitution.yaml'))).toBe(false);
  });

  it('a stale expected sha is a conflict and writes nothing; the current sha saves', async () => {
    const storage = new FsStorage();
    const path = join(dataDir, 'constitution.yaml');
    writeFileSync(path, 'missions:\n  enabled: true\n');
    const shown = await readMissionsSettingsSha256(storage, dataDir);
    // The CLI disables missions after the owner's page loaded the block.
    const cli = await saveMissionsSettings(
      storage,
      dataDir,
      { enabled: false },
      { expectedSha256: shown },
    );
    expect(cli.ok).toBe(true);
    const stale = await saveMissionsSettings(
      storage,
      dataDir,
      { enabled: true },
      { expectedSha256: shown },
    );
    expect(stale).toMatchObject({ ok: false, conflict: true });
    expect(readFileSync(path, 'utf8')).toBe('missions:\n  enabled: false\n');
    const fresh = await readMissionsSettingsSha256(storage, dataDir);
    expect(fresh).not.toBe(shown);
    expect(
      await saveMissionsSettings(storage, dataDir, { enabled: true }, { expectedSha256: fresh }),
    ).toMatchObject({ ok: true });
  });

  it('a missions save and an initiatives save landing together lose neither block', async () => {
    const storage = new FsStorage();
    const path = join(dataDir, 'constitution.yaml');
    writeFileSync(path, '# keep\nbudget:\n  maxUsdPerSession: 5\n');
    for (let i = 0; i < 20; i++) {
      const [a, b] = await Promise.all([
        saveMissionsSettings(storage, dataDir, { enabled: true, maxLevel: i % 5 }),
        writeConstitutionBlock(storage, path, 'initiatives', { maxUsdPerDay: i + 1 }),
      ]);
      expect(a.ok && b.ok).toBe(true);
      const text = readFileSync(path, 'utf8');
      expect(text).toContain(`maxLevel: ${i % 5}`);
      expect(text).toContain(`maxUsdPerDay: ${i + 1}`);
      expect(text).toContain('# keep');
    }
  });

  it('readMissionCharterFile returns the text and the parsed charter, or null charter when it is invalid', async () => {
    const storage = new FsStorage();
    expect(await readMissionCharterFile(storage, dataDir, 'm1')).toBeNull();
    mkdirSync(join(dataDir, 'missions', 'm1'), { recursive: true });
    writeFileSync(join(dataDir, 'missions', 'm1', 'charter.yaml'), 'id: [x');
    const bad = await readMissionCharterFile(storage, dataDir, 'm1');
    expect(bad).toMatchObject({ yaml: 'id: [x', charter: null });
  });
});

describe('createStandaloneMissions', () => {
  it('is inert while missions are off and no ledger exists: no db, no lock file', async () => {
    const standalone = createStandaloneMissions({
      storage: new FsStorage(),
      dataDir,
      personalities: { get: () => undefined },
    });
    const { view } = await standalone.missions.open();
    expect(view.listMissions()).toEqual([]);
    await expect(standalone.missions.transition('m1', { state: 'paused' }, 'cli')).rejects.toThrow(
      /missions_disabled/,
    );
    await standalone.dispose();
    const storage = new FsStorage();
    expect(await storage.exists(join(dataDir, 'missions.db'))).toBe(false);
    expect(await storage.exists(join(dataDir, 'missions.write.lock'))).toBe(false);
  });
});

describe('createMissionEnvironment setup probes (preflight stalls)', () => {
  const routed: Config = {
    ...CONFIG,
    executionSandbox: { remote: 'sandbox', provider: 'docker', for: { coder: 'docker' } },
  };
  beforeEach(() => {
    PERSONALITIES.coder = { id: 'coder', name: 'Coder', toolset: ['terminal', 'run_code'] };
  });
  afterEach(() => {
    delete PERSONALITIES.coder;
  });

  it('personalityToolsInSandbox answers pass or fail from the config, not "cannot tell"', async () => {
    const e = env({}, routed);
    expect(await e.probes.personalityToolsInSandbox?.('coder', 'docker')).toBe(true);
    expect(await e.probes.personalityToolsInSandbox?.('coder', 'e2b')).toBe(false);
    const noGoals: Config = {
      ...routed,
      executionSandbox: { ...routed.executionSandbox, workloads: ['evals'] },
    };
    expect(await env({}, noGoals).probes.personalityToolsInSandbox?.('coder', 'docker')).toBe(
      false,
    );
    expect(await env({}, null).probes.personalityToolsInSandbox?.('coder', 'docker')).toBeNull();
  });

  it('setupSettings reads goals.verifier, workloads and the registered providers', async () => {
    const e = env(
      {},
      {
        ...routed,
        executionSandbox: { ...routed.executionSandbox, workloads: ['evals'] },
        goals: { verifier: { mode: 'required', personalities: ['engineer'] } },
      },
    );
    const s = await e.probes.setupSettings?.();
    expect(s).toMatchObject({
      verifier: { mode: 'required', personalities: ['engineer'], image: undefined },
      goalsInSandbox: false,
    });
    expect(s?.sandboxProviders).toContain('docker');
    expect(s?.sandboxProviders).not.toContain('sandbox-docker');
    expect((await env({}, CONFIG).probes.setupSettings?.())?.verifier.mode).toBe('off');
    expect(await env({}, null).probes.setupSettings?.()).toBeNull();
  });

  // G-MSN-WSFOLDER: the preflight vet is `vetWorkspaceFolder` with `claim: false`.
  it('workspaceFolder vets without creating anything, and cannot tell without a state dir', async () => {
    const e = env({ stateDir: dataDir, homeDir: home });
    const ok = await e.probes.workspaceFolder?.('~/work/auth', { missionId: 'm1' });
    expect(ok).toEqual({ ok: true });
    expect(existsSync(join(home, 'work'))).toBe(false);
    const inState = await e.probes.workspaceFolder?.(join(dataDir, 'x'), { missionId: 'm1' });
    expect(inState).toMatchObject({ ok: false, code: 'workspace_folder_state_dir' });
    const remote = await e.probes.workspaceFolder?.('~/work/auth', {
      missionId: 'm1',
      gitRemote: join(home, 'work'),
    });
    expect(remote).toMatchObject({ ok: false, code: 'workspace_folder_git_remote' });
    expect(await env().probes.workspaceFolder?.('~/work/auth', { missionId: 'm1' })).toBeNull();
  });

  it('gitRemoteExists and networkBlocked', async () => {
    const e = env({ pathExists: (p) => p === '/srv/there.git' });
    expect(await e.probes.gitRemoteExists?.('/srv/there.git')).toBe(true);
    expect(await e.probes.gitRemoteExists?.('/srv/gone.git')).toBe(false);
    // A loopback host is refused unless the personality opts in; an unknown personality cannot be told.
    expect(await e.probes.networkBlocked?.('engineer', ['localhost:3000'])).toEqual([
      'localhost:3000',
    ]);
    expect(await e.probes.networkBlocked?.('ghost', ['localhost:3000'])).toBeNull();
  });
});
