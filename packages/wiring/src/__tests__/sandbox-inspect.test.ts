// Who may read which workspace through `sandbox_inspect` (plan 08 Task 1.5.2):
// packages/wiring/src/sandbox-inspect.ts, over a real manager on the fake.
import { SandboxLifecycleManager, type SandboxRow } from '@ethosagent/execution-sandbox';
import {
  collectExec,
  createFakeSandboxProvider,
  createMemoryLedger,
} from '@ethosagent/execution-sandbox/testing';
import { createSandboxInspectTool, SANDBOX_INSPECT_TOOL } from '@ethosagent/tools-sandbox';
import type { Goal, SecretsResolver, ToolContext } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { buildPersonalityToolExclude } from '../personality-tool-exclude';
import { createSandboxInspectPort } from '../sandbox-inspect';
import { policyOf } from '../sandbox-policy';

const noSecrets: SecretsResolver = {
  get: async () => null,
  set: async () => undefined,
  delete: async () => undefined,
  list: async () => [],
};

async function rig() {
  const ledger = createMemoryLedger();
  const manager = new SandboxLifecycleManager({
    provider: createFakeSandboxProvider({ mode: 'filesystem' }),
    ledger,
    spec: {
      template: 't',
      cpu: 1,
      memoryMb: 512,
      egress: { mode: 'block', honoured: true },
      backstopIdleMs: 60_000,
    },
    processHolder: 'process:1:boot',
  });
  for (const key of [
    'goal:mine',
    'goal:theirs',
    'goal:private',
    'session:web:me',
    'session:web:you',
    'job:j1',
    'eval:e1',
  ]) {
    const { chunks } = await manager.exec(key, `echo ${key} > /workspace/k.txt`, { env: {} });
    await collectExec(chunks);
  }
  const goals: Record<string, Partial<Goal>> = {
    mine: { id: 'mine', personalityId: 'eng', origin: 'cli' },
    theirs: { id: 'theirs', personalityId: 'other', origin: 'cli' },
    private: { id: 'private', personalityId: 'eng', origin: 'telegram:dm' },
    gone: { id: 'gone', personalityId: 'eng', origin: 'cli' },
  };
  const known = new Set(['fake']);
  const port = createSandboxInspectPort({
    runtime: {
      row: async (key) => ledger.getByKey(key) as SandboxRow | null,
      known: (name) => known.has(name),
      managerFor: async () => manager,
      boundEnv: {},
      seedDir: undefined,
      policy: { get: () => policyOf(undefined), refresh: async () => false },
    },
    goals: { get: (id) => (goals[id] as Goal | undefined) ?? null },
    originAudience: (origin) => (origin === 'cli' ? 'shared' : 'private'),
    secrets: noSecrets,
  });
  const tool = createSandboxInspectTool(port);
  const ctx = (over: Partial<ToolContext> = {}) =>
    ({
      sessionKey: 'web:me',
      personalityId: 'eng',
      roomAudience: 'private',
      ...over,
    }) as ToolContext;
  const cat = (workspace: string, c = ctx()) =>
    tool.execute({ workspace, op: 'cat', path: '/workspace/k.txt' }, c);
  return { tool, cat, ctx, known };
}

describe('sandbox_inspect permissions (plan 08 Task 1.5.2)', () => {
  it("reads the caller's own goal and own session", async () => {
    const { cat } = await rig();
    expect(await cat('goal:mine')).toEqual({ ok: true, value: 'goal:mine\n' });
    expect(await cat('session:web:me')).toEqual({ ok: true, value: 'session:web:me\n' });
  });

  it('a key with no row in this ledger (another deployment) is not found', async () => {
    const { cat } = await rig();
    expect(await cat('goal:gone')).toMatchObject({
      ok: false,
      error: 'no such workspace: goal:gone',
    });
  });

  it('a key on a provider not registered in this process is not found', async () => {
    const { cat, known } = await rig();
    known.delete('fake');
    expect(await cat('goal:mine')).toMatchObject({
      ok: false,
      error: 'no such workspace: goal:mine',
    });
  });

  it("another personality's goal is not found", async () => {
    const { cat } = await rig();
    expect(await cat('goal:theirs')).toMatchObject({
      ok: false,
      error: 'no such workspace: goal:theirs',
    });
  });

  it("a shared turn cannot read a private goal's workspace; a private turn can", async () => {
    const { cat, ctx } = await rig();
    expect(await cat('goal:private', ctx({ roomAudience: 'shared' }))).toMatchObject({ ok: false });
    expect(await cat('goal:private', ctx())).toEqual({ ok: true, value: 'goal:private\n' });
    expect(await cat('goal:mine', ctx({ roomAudience: 'shared' }))).toMatchObject({ ok: true });
  });

  it("another session's workspace is not found; a sub-agent reads its root session's", async () => {
    const { cat, ctx } = await rig();
    expect(await cat('session:web:you')).toMatchObject({ ok: false });
    const sub = ctx({ sessionKey: 'web:me:sub-1', rootSessionKey: 'web:me' });
    expect(await cat('session:web:me', sub)).toMatchObject({ ok: true });
  });

  it('job: and eval: workspaces are refused', async () => {
    const { cat } = await rig();
    for (const key of ['job:j1', 'eval:e1']) {
      expect(await cat(key)).toMatchObject({
        ok: false,
        error: 'sandbox_inspect: job: and eval: workspaces cannot be inspected',
      });
    }
  });

  it('the tool is hidden from every personality whose toolset does not list it', () => {
    const exclude = buildPersonalityToolExclude(undefined);
    expect(exclude({ id: 'a', name: 'A' })).toContain(SANDBOX_INSPECT_TOOL);
    expect(exclude({ id: 'b', name: 'B', toolset: ['terminal'] })).toContain(SANDBOX_INSPECT_TOOL);
    expect(exclude({ id: 'c', name: 'C', toolset: [SANDBOX_INSPECT_TOOL] })).not.toContain(
      SANDBOX_INSPECT_TOOL,
    );
  });
});
