// Plan 08 Wave 1 (maintainer, 2026-11-29): file tools stay on the host on a sandbox posture,
// and a prompt note tells the model where the seam is. Mirrors the ssh note
// (`createRemoteExecutionInjector`, compose-tools.ts). The note is static per personality
// (provider, capabilities, workloads and seed dir come from config), so the cached prompt
// prefix stays byte-identical across turns (prompt-prefix-stability.test.ts, packages/core).
import { describe, expect, it } from 'vitest';
import { type SandboxNoteTarget, sandboxNoteContent } from '../sandbox-prompt-note';

const ALL = ['goals', 'evals', 'jobs', 'chat'] as const;
const base: SandboxNoteTarget = { provider: 'e2b', hibernate: 'memory', workloads: ALL };

describe('sandboxNoteContent', () => {
  it('names the provider, the exec tools, the host file tools and the split', () => {
    const text = sandboxNoteContent(base);
    expect(text).toContain('## Cloud sandbox execution');
    expect(text).toContain('`e2b`');
    for (const tool of ['terminal', 'run_code', 'run_tests', 'lint'])
      expect(text).toContain(`\`${tool}\``);
    for (const tool of [
      'read_file',
      'write_file',
      'patch_file',
      'list_directory',
      'search_files',
    ]) {
      expect(text).toContain(`\`${tool}\``);
    }
    expect(text).toContain('stay on THIS machine');
    expect(text).toContain('does not exist in the sandbox');
    expect(text).toContain('cannot be read with `read_file`');
    expect(text).toMatch(/cat.*heredoc/);
    expect(text).toContain('`process_*`');
  });

  it.each([
    ['memory', /running processes survive/],
    ['filesystem', /files survive but every process is stopped/],
    ['none', /does not survive: the next command may get an empty workspace/],
  ] as const)('hibernate %s: the wording follows the capability', (hibernate, re) => {
    expect(sandboxNoteContent({ ...base, hibernate })).toMatch(re);
  });

  it('names the seed checkout as the workspace root when seeding is configured', () => {
    expect(sandboxNoteContent({ ...base, seedDir: '/workspace/repo' })).toContain(
      'the repository is checked out at `/workspace/repo`',
    );
    expect(sandboxNoteContent(base)).toContain("the provider's default working directory");
  });

  it('all four workloads: unconditional; fewer: says which work runs where', () => {
    expect(sandboxNoteContent(base)).not.toContain('Only');
    const goalsOnly = sandboxNoteContent({ ...base, workloads: ['goals'] });
    expect(goalsOnly).toContain('Only goal attempts run there');
    expect(goalsOnly).toContain('every other turn runs these tools on its normal backend');
    expect(sandboxNoteContent({ ...base, workloads: ['goals', 'chat'] })).toContain(
      'Only goal attempts and chat sessions run there',
    );
  });

  it('fewer workloads with a refused normal backend: says other work is refused, not run elsewhere', () => {
    const text = sandboxNoteContent({ ...base, workloads: ['goals'], otherWork: 'refused' });
    expect(text).toContain('Only goal attempts run there');
    expect(text).toContain('refused');
    expect(text).not.toContain('normal backend');
  });

  it('is byte-identical for the same target (static prefix)', () => {
    expect(sandboxNoteContent(base)).toBe(sandboxNoteContent({ ...base }));
  });
});

describe('sandboxNoteInjector over the real routing (compose-tools registration)', () => {
  async function setup(sandbox: Record<string, unknown>) {
    const { DefaultExecutionBackendRegistry } = await import('@ethosagent/core');
    const { DefaultSandboxProviderRegistry } = await import('@ethosagent/execution-sandbox');
    const { createFakeSandboxProvider, createMemoryLedger } = await import(
      '@ethosagent/execution-sandbox/testing'
    );
    const { noopLogger } = await import('@ethosagent/logger');
    const { InMemoryStorage } = await import('@ethosagent/storage-fs');
    const { composeSandbox } = await import('../compose-sandbox');
    const { createExecutionRouting } = await import('../compose-tools');
    const { sandboxNoteInjector } = await import('../sandbox-prompt-note');
    const registry = new DefaultSandboxProviderRegistry();
    registry.register('fake', () =>
      createFakeSandboxProvider({ mode: 'filesystem', egress: 'domain' }),
    );
    const secrets = {
      get: async () => null,
      set: async () => {},
      delete: async () => {},
      list: async () => [],
    };
    const rt = composeSandbox({
      sandbox,
      registry,
      dataDir: '/state',
      storage: new InMemoryStorage(),
      secrets,
      logger: noopLogger,
      ledger: createMemoryLedger(),
      startReapers: false,
    });
    const people = [
      { id: 'engineer', name: 'engineer', toolset: ['terminal'] },
      { id: 'chat', name: 'chat', toolset: [] },
    ] as never as Array<{ id: string }>;
    const routing = await createExecutionRouting({
      personalities: { get: (id: string) => people.find((p) => p.id === id) as never },
      activePerson: people[1] as never,
      registry: new DefaultExecutionBackendRegistry(),
      sandbox: rt,
      secrets,
      logger: noopLogger,
      substitutionVars: { ethosHome: '/state', cwd: '/tmp' },
      disableDocker: true,
      containerized: { env: {}, fileExists: () => false, readFile: () => null },
    });
    return sandboxNoteInjector(routing, rt);
  }

  it('present for the sandbox personality, naming the provider and its filesystem-only hibernate', async () => {
    const inj = await setup({ for: { engineer: 'fake' } });
    const text = (await inj.inject({ personalityId: 'engineer' } as never))?.content ?? '';
    expect(text).toContain('`fake` provider');
    expect(text).toMatch(/every process is stopped/);
  });

  it('absent for a local personality on the same deployment, and with no personality', async () => {
    const inj = await setup({ for: { engineer: 'fake' } });
    expect(await inj.inject({ personalityId: 'chat' } as never)).toBeNull();
    expect(await inj.inject({} as never)).toBeNull();
  });

  it('workloads [goals] with no normal sandboxed backend: the note follows the router and says refused', async () => {
    // docker disabled and no ssh: the engineer's normal posture has no backend, so the router
    // refuses every non-goal exec (SANDBOX_NORMAL_REFUSAL); the note must not claim otherwise.
    const inj = await setup({ for: { engineer: 'fake' }, workloads: ['goals'] });
    const text = (await inj.inject({ personalityId: 'engineer' } as never))?.content ?? '';
    expect(text).toContain('Only goal attempts run there');
    expect(text).toContain('refused');
    expect(text).not.toContain('runs these tools on its normal backend');
  });

  it('workloads [goals]: says only goal attempts run there', async () => {
    const inj = await setup({ for: { engineer: 'fake' }, workloads: ['goals'] });
    const text = (await inj.inject({ personalityId: 'engineer' } as never))?.content ?? '';
    expect(text).toContain('Only goal attempts run there');
  });
});
