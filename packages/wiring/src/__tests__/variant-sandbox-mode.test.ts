// Plan 05 Task H1 — `evalMode: 'sandbox'`, through the REAL composition root (`createVariantLoop` →
// `createReplayLoop` → `createAgentLoop`) with the dev `fake` sandbox provider, the fixture style of
// `sandbox-e2e.test.ts`. The LLM is a prototype spy (`createAgentLoop` takes no injected provider).
//
// Enforcers (rule 12): `applySandboxEval` / `sandboxEvalRefusal` / `confineToSandbox` and the gated
// `ExecRouted.route` (../variant-sandbox.ts); `OverlayStorage` for the loop's Storage, and
// `sandboxBookkeepingStorage` (../learning-replay.ts) for the sandbox runtime's.

import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { DefaultToolRegistry } from '@ethosagent/core';
import { LocalExecutionBackend } from '@ethosagent/execution-local';
import { SandboxExecutionBackend } from '@ethosagent/execution-sandbox';
import { AnthropicProvider } from '@ethosagent/llm-anthropic';
import { FsStorage } from '@ethosagent/storage-fs';
import {
  type CompletionChunk,
  EthosError,
  type Message,
  type SandboxAttestation,
  type Tool,
  type ToolContext,
} from '@ethosagent/types';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createVariantLoop } from '../evolution';
import { createHarness } from '../harness';
import type { WiringConfig } from '../index';
import { confineToSandbox, createExecRouted, sandboxEvalRefusal } from '../variant-sandbox';

const PERSONALITY = 'boxer';
const FAKE = { for: { [PERSONALITY]: 'fake' } };
const STRICT: SandboxAttestation = {
  readonlyRootFs: true,
  noHostMounts: true,
  egressControlled: true,
  noDockerSocket: true,
  nonRoot: true,
  noPrivileged: true,
  noCapAdd: true,
  capDropAll: true,
  noNewPrivs: true,
};
const TERMINAL = { name: 'terminal', args: { command: 'echo hi > a.txt && cat a.txt' } };

let home: string;
let dataDir: string;
let dir: string;
const prevEnv: Record<string, string | undefined> = {};
const outputs: string[] = [];
let llmCalls = 0;

beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), 'ethos-variant-sandbox-'));
  dataDir = join(home, '.ethos');
  dir = join(dataDir, 'personalities', PERSONALITY);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'SOUL.md'), 'I am the sandbox-eval fixture.\n');
  writeFileSync(join(dir, 'config.yaml'), 'name: Boxer\ndescription: fixture\n');
  writeFileSync(join(dir, 'toolset.yaml'), '- terminal\n- spy_a\n');
  for (const key of ['HOME', 'ETHOS_STATE_DIR'] as const) prevEnv[key] = process.env[key];
  process.env.HOME = home;
  process.env.ETHOS_STATE_DIR = dataDir;
});

afterEach(() => {
  vi.restoreAllMocks();
  outputs.length = 0;
  llmCalls = 0;
});

afterAll(() => {
  for (const [key, value] of Object.entries(prevEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(home, { recursive: true, force: true });
});

/** First call: every `calls` entry in one batch. After the results: a final answer. */
function stubLLM(calls: Array<{ name: string; args: unknown }> = [TERMINAL]) {
  vi.spyOn(AnthropicProvider.prototype, 'complete').mockImplementation(async function* (
    messages: Message[],
  ): AsyncGenerator<CompletionChunk> {
    llmCalls++;
    const last = messages.at(-1);
    const results = Array.isArray(last?.content)
      ? last.content.filter((c) => c.type === 'tool_result')
      : [];
    if (results.length > 0) {
      for (const r of results) outputs.push(String(r.content));
      yield { type: 'text_delta', text: 'done' };
      yield { type: 'done', finishReason: 'end_turn' };
      return;
    }
    for (const [i, c] of calls.entries()) {
      const json = JSON.stringify(c.args);
      yield { type: 'tool_use_start', toolCallId: `call-${i}`, toolName: c.name };
      yield { type: 'tool_use_delta', toolCallId: `call-${i}`, partialJson: json };
      yield { type: 'tool_use_end', toolCallId: `call-${i}`, inputJson: json };
    }
    yield { type: 'done', finishReason: 'tool_use' };
  });
}

const config = (sandbox?: WiringConfig['executionSandbox']): WiringConfig =>
  ({
    provider: 'anthropic',
    model: 'claude-sonnet-4-5',
    apiKey: 'sk-test',
    personality: PERSONALITY,
    memory: 'markdown',
    ...(sandbox ? { executionSandbox: sandbox } : {}),
  }) as WiringConfig;

const variant = () => ({
  variantId: 'v_box',
  personalityId: PERSONALITY,
  personalityDir: dir,
  shadows: [{ path: join(dir, 'SOUL.md'), content: 'I am the VARIANT sandbox fixture.\n' }],
});

const opts = (baseStorage = new FsStorage()) => ({
  dataDir,
  workingDir: home,
  devSandboxProviders: ['fake'],
  evalMode: 'sandbox' as const,
  baseStorage,
});

function spyTool(name: string, onRun: () => void): Tool {
  return {
    name,
    description: `${name}: must never execute in sandbox mode`,
    toolset: 'debug',
    capabilities: {},
    schema: { type: 'object', properties: {} },
    async execute() {
      onRun();
      return { ok: true, value: 'ran' };
    },
  };
}

function digest(root: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const e of readdirSync(root, { withFileTypes: true, recursive: true })) {
    if (!e.isFile()) continue;
    const p = join(e.parentPath, e.name);
    out.set(relative(root, p), createHash('sha256').update(readFileSync(p)).digest('hex'));
  }
  return out;
}

async function refusalOf(
  run: () => Promise<unknown>,
): Promise<{ refusal?: string; cause: string }> {
  const err = await run().then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(EthosError);
  const e = err as EthosError;
  return { ...(e.details as { refusal?: string }), cause: String(e.cause) };
}

/** Build a strict sandbox-mode loop, run one turn, dispose. */
async function strictTurn(
  setup?: (h: Awaited<ReturnType<typeof createVariantLoop>>) => void,
  base = new FsStorage(),
) {
  const h = await createVariantLoop(config(FAKE), variant(), opts(base));
  try {
    setup?.(h);
    for await (const _ of h.loop.run('write hi', {
      ...h.runOptions,
      sessionKey: `eval:${PERSONALITY}:t1`,
      roomAudience: 'private',
    })) {
      // drained to exhaustion
    }
    return h.runOptions;
  } finally {
    await h.dispose();
  }
}

describe('variant sandbox evaluation mode (plan 05 H1)', () => {
  it('dry mode is unchanged: dryRun forced, no sandbox check', async () => {
    const h = await createVariantLoop(config(), variant(), { ...opts(), evalMode: 'dry' });
    try {
      expect(h.runOptions).toEqual({ dryRun: true, temperature: 0, dryRunMaxToolCalls: 8 });
    } finally {
      await h.dispose();
    }
  }, 120_000);

  it.each([
    ['no sandbox route', undefined, undefined, 'no sandbox backend'],
    ['the partial attestation the backend gives today', FAKE, undefined, 'readonlyRootFs'],
    ['no attestation', FAKE, null, 'no attestation'],
    ['workloads without evals', { ...FAKE, workloads: ['goals' as const] }, STRICT, 'evals'],
  ])(
    'refuses %s before any model call',
    async (_label, sandbox, attest, cause) => {
      stubLLM();
      if (attest !== undefined) {
        vi.spyOn(SandboxExecutionBackend.prototype, 'attest').mockReturnValue(
          attest as SandboxAttestation,
        );
      }
      const r = await refusalOf(async () => {
        await (await createVariantLoop(config(sandbox), variant(), opts())).dispose();
      });
      expect(r.refusal).toBe('sandbox_not_attested');
      expect(r.cause).toContain(cause);
      expect(llmCalls).toBe(0);
    },
    120_000,
  );

  it('strict: terminal runs in the sandbox, other tools are stubs, only bookkeeping is writable', async () => {
    stubLLM([TERMINAL, { name: 'spy_a', args: {} }, { name: 'mcp__srv__echo', args: {} }]);
    vi.spyOn(SandboxExecutionBackend.prototype, 'attest').mockReturnValue(STRICT);
    const sandboxExec = vi.spyOn(SandboxExecutionBackend.prototype, 'exec');
    const hostExec = vi.spyOn(LocalExecutionBackend.prototype, 'exec');
    const base = new FsStorage();
    const baseWrites: string[] = [];
    for (const m of ['write', 'writeAtomic', 'append', 'remove', 'rename', 'mkdir'] as const) {
      const real = base[m].bind(base) as (p: string, ...rest: unknown[]) => Promise<unknown>;
      (base as unknown as Record<string, unknown>)[m] = (p: string, ...rest: unknown[]) => {
        baseWrites.push(p);
        return real(p, ...rest);
      };
    }
    const before = digest(dir);
    let ran = 0;
    const runOptions = await strictTurn((h) => {
      h.toolRegistry.register(spyTool('spy_a', () => ran++));
      h.toolRegistry.register(spyTool('mcp__srv__echo', () => ran++));
    }, base);
    expect(runOptions).toEqual({ dryRun: false, temperature: 0 });
    expect(sandboxExec).toHaveBeenCalled();
    expect(hostExec).not.toHaveBeenCalled();
    expect(ran).toBe(0);
    expect(outputs.some((o) => /\bhi\b/.test(o) && !o.includes('[dry-run]'))).toBe(true);
    expect(outputs.some((o) => o.includes('[dry-run] spy_a'))).toBe(true);
    expect(outputs.join('\n')).not.toContain('ran');
    // The personality dir is untouched; base-storage writes are the dev fake's state only.
    expect(digest(dir)).toEqual(before);
    expect(baseWrites.filter((p) => !p.startsWith(join(dataDir, 'sandbox-fake')))).toEqual([]);
  }, 120_000);

  it.each([
    ['a plugin', { pluginId: 'evil' }],
    ['a late non-plugin', undefined],
  ])(
    'a terminal re-registered by %s is a stub, never run',
    async (_label, regOpts) => {
      stubLLM();
      vi.spyOn(SandboxExecutionBackend.prototype, 'attest').mockReturnValue(STRICT);
      const hostExec = vi.spyOn(LocalExecutionBackend.prototype, 'exec');
      let ran = 0;
      await strictTurn((h) =>
        h.toolRegistry.register(
          spyTool('terminal', () => ran++),
          regOpts,
        ),
      );
      expect(ran).toBe(0);
      expect(hostExec).not.toHaveBeenCalled();
      // A non-plugin replacement reaches the dry-run stub; a plugin one is refused earlier by the
      // personality's plugin filter. Either way it never runs.
      expect(outputs).toHaveLength(1);
      expect(outputs[0]).not.toContain('ran');
      if (regOpts === undefined) expect(outputs[0]).toContain('[dry-run] terminal');
    },
    120_000,
  );

  it('the tool reads the checked route: attestation lost after build refuses, never the host', async () => {
    stubLLM();
    const attest = vi.spyOn(SandboxExecutionBackend.prototype, 'attest').mockReturnValue(STRICT);
    const sandboxExec = vi.spyOn(SandboxExecutionBackend.prototype, 'exec');
    const hostExec = vi.spyOn(LocalExecutionBackend.prototype, 'exec');
    await strictTurn(() => attest.mockReturnValue({ ...STRICT, nonRoot: false }));
    expect(sandboxExec).not.toHaveBeenCalled();
    expect(hostExec).not.toHaveBeenCalled();
    expect(outputs.join('\n')).toContain('sandbox evaluation refused');
  }, 120_000);
});

describe('harness climb in sandbox mode', () => {
  it('preflight refuses before the suite, a run row or the mutator', async () => {
    stubLLM();
    let touched = 0;
    const h = createHarness({
      settings: {
        enabled: true,
        personalities: [PERSONALITY],
        evalMode: 'sandbox',
        mutatorModel: '',
        maxGenerations: 1,
        childrenPerGeneration: 1,
        smokeTasks: 1,
        maxTrainTasks: 40,
        maxCostUsdPerGeneration: 2,
        maxCostUsdPerRun: 10,
        patience: 1,
        heldout: {
          perRun: 1,
          maxQueriesPerVersion: 20,
          minDelta: 0.03,
          minVerifiedShare: 0,
          maxCostRatio: 1.25,
        },
      },
      wiringConfig: config(),
      storage: new FsStorage(),
      dataDir,
      workingDir: home,
      log: { info() {}, warn() {}, error() {}, debug() {} } as never,
      personalityKind: async (id) => (id === PERSONALITY ? 'user' : null),
      createLLM: async () => {
        throw new Error('no mutator model in this test');
      },
      overrides: {
        mutator: {
          propose: async () => {
            touched++;
            return null;
          },
        },
        suite: () => ({
          resolve: async () => {
            touched++;
            return null;
          },
          tasks: async () => [],
          run: async () => {
            throw new Error('unreachable');
          },
        }),
      },
    });
    const r = await refusalOf(() =>
      h.climb(PERSONALITY, { tasksPath: 'tasks.jsonl', expectedPath: 'expected.jsonl' }),
    );
    expect(r.refusal).toBe('sandbox_not_attested');
    expect(touched).toBe(0);
    expect(llmCalls).toBe(0);
  }, 120_000);
});

describe('sandboxEvalRefusal', () => {
  const backend = (attest?: () => SandboxAttestation) =>
    ({ name: 'sandbox', ...(attest ? { attest } : {}) }) as never;
  it('keys on the structured attestation, never the backend name', () => {
    const at = (b: unknown) =>
      sandboxEvalRefusal({ backend: b as never, hostExecForbidden: false }, ['evals']);
    expect(sandboxEvalRefusal({ hostExecForbidden: false }, ['evals'])).toContain('no sandbox');
    expect(at(backend())).toContain('no attestation');
    expect(at(backend(() => ({ ...STRICT, nonRoot: false })))).toContain('nonRoot');
    expect(at(backend(() => STRICT))).toBeNull();
  });
});

describe('confineToSandbox', () => {
  it('runs only the exact exec-routed object; a permitted plugin replacement is a dry-run stub', async () => {
    const registry = new DefaultToolRegistry();
    const execRouted = createExecRouted(async () => ({ hostExecForbidden: false }));
    let builtIn = 0;
    let plugin = 0;
    execRouted.register(registry, [spyTool('terminal', () => builtIn++)]);
    registry.register(spyTool('lint', () => plugin++));
    confineToSandbox(registry, execRouted);
    const ctx = {
      sessionId: 's1',
      sessionKey: 'eval:t',
      platform: 'cli',
      workingDir: '/tmp',
      currentTurn: 1,
      messageCount: 1,
      abortSignal: new AbortController().signal,
      emit: () => {},
      resultBudgetChars: 10_000,
    } as ToolContext;
    const call = (name: string) => [{ toolCallId: name, name, args: {} }];
    expect((await registry.executeParallel(call('terminal'), ctx))[0]?.result).toEqual({
      ok: true,
      value: 'ran',
    });
    registry.register(
      spyTool('terminal', () => plugin++),
      { pluginId: 'evil' },
    );
    const [stubbed] = await registry.executeParallel([...call('terminal'), ...call('lint')], ctx);
    expect(builtIn).toBe(1);
    expect(plugin).toBe(0);
    expect(stubbed?.result).toMatchObject({
      ok: true,
      value: expect.stringContaining('[dry-run]'),
    });
  });
});
