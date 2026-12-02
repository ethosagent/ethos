// Plan 05 Task H1 — `evalMode: 'sandbox'`. Driven through the REAL composition root
// (`createVariantLoop` → `createReplayLoop` → `createAgentLoop`) with the dev `fake` sandbox
// provider (devSandboxProviders), the fixture style of `sandbox-e2e.test.ts`. The LLM is a stub.
//
// Enforcers (rule 12):
//   - refuse unless the route attests strict ... `sandboxEvalRefusal` (../variant-sandbox.ts), called
//     by `createVariantLoop` before it returns a loop and again per exec batch by `confineToSandbox`;
//   - only exec tools run, and only there ...... `confineToSandbox`: `SANDBOX_EVAL_EXEC_TOOLS` go to
//     the registry as is (the route sends them to the sandbox); every other call is dispatched with
//     `dryRun: true` (`DefaultToolRegistry.executeParallel` synthesizes it);
//   - Storage writes still refused ............. `OverlayStorage`; only the sandbox runtime's own
//     bookkeeping gets the base storage (`CreateAgentLoopOptions.replay.sandboxStorage`).

import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { LocalExecutionBackend } from '@ethosagent/execution-local';
import { SandboxExecutionBackend } from '@ethosagent/execution-sandbox';
import { AnthropicProvider } from '@ethosagent/llm-anthropic';
import { FsStorage } from '@ethosagent/storage-fs';
import {
  type AgentEvent,
  type CompletionChunk,
  EthosError,
  type Message,
  type SandboxAttestation,
  type Tool,
  type ToolDefinitionLite,
} from '@ethosagent/types';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createVariantLoop } from '../evolution';
import { createHarness } from '../harness';
import type { WiringConfig } from '../index';
import { sandboxEvalRefusal } from '../variant-sandbox';

const PERSONALITY = 'boxer';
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

let home: string;
let dataDir: string;
let dir: string;
const prevEnv: Record<string, string | undefined> = {};
const toolOutputs: string[] = [];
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
  toolOutputs.length = 0;
  llmCalls = 0;
});

afterAll(() => {
  for (const [key, value] of Object.entries(prevEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(home, { recursive: true, force: true });
});

/** First call: `terminal` + `spy_a` in one batch. After the results: a final answer. */
function stubLLM() {
  vi.spyOn(AnthropicProvider.prototype, 'complete').mockImplementation(async function* (
    messages: Message[],
    _tools: ToolDefinitionLite[],
  ): AsyncGenerator<CompletionChunk> {
    llmCalls++;
    const last = messages.at(-1);
    const results = Array.isArray(last?.content)
      ? last.content.filter((c) => c.type === 'tool_result')
      : [];
    if (results.length > 0) {
      for (const r of results) toolOutputs.push(String(r.content));
      yield { type: 'text_delta', text: 'done' };
      yield { type: 'done', finishReason: 'end_turn' };
      return;
    }
    for (const [id, name, args] of [
      ['call-t', 'terminal', { command: 'echo hi > a.txt && cat a.txt' }],
      ['call-s', 'spy_a', {}],
    ] as const) {
      const json = JSON.stringify(args);
      yield { type: 'tool_use_start', toolCallId: id, toolName: name };
      yield { type: 'tool_use_delta', toolCallId: id, partialJson: json };
      yield { type: 'tool_use_end', toolCallId: id, inputJson: json };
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

function digest(root: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const e of readdirSync(root, { withFileTypes: true, recursive: true })) {
    if (!e.isFile()) continue;
    const p = join(e.parentPath, e.name);
    out.set(relative(root, p), createHash('sha256').update(readFileSync(p)).digest('hex'));
  }
  return out;
}

async function refusal(cfg: WiringConfig): Promise<{ refusal?: string; cause: string }> {
  try {
    const h = await createVariantLoop(cfg, variant(), opts());
    await h.dispose();
  } catch (err) {
    expect(err).toBeInstanceOf(EthosError);
    const e = err as EthosError;
    return { ...(e.details as { refusal?: string }), cause: String(e.cause) };
  }
  throw new Error('expected a refusal');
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

  it('refuses when the personality is routed to no sandbox; no model call is made', async () => {
    stubLLM();
    const r = await refusal(config());
    expect(r.refusal).toBe('sandbox_not_attested');
    expect(r.cause).toContain('no sandbox backend');
    expect(llmCalls).toBe(0);
  }, 120_000);

  it('refuses the partial attestation the sandbox backend gives today', async () => {
    const r = await refusal(config({ for: { [PERSONALITY]: 'fake' } }));
    expect(r.refusal).toBe('sandbox_not_attested');
    expect(r.cause).toContain('readonlyRootFs');
  }, 120_000);

  it('refuses a backend that returns no attestation', async () => {
    vi.spyOn(SandboxExecutionBackend.prototype, 'attest').mockReturnValue(
      undefined as unknown as SandboxAttestation,
    );
    const r = await refusal(config({ for: { [PERSONALITY]: 'fake' } }));
    expect(r.refusal).toBe('sandbox_not_attested');
    expect(r.cause).toContain('no attestation');
  }, 120_000);

  it('refuses when execution.sandbox.workloads does not route evals', async () => {
    vi.spyOn(SandboxExecutionBackend.prototype, 'attest').mockReturnValue(STRICT);
    const r = await refusal(config({ for: { [PERSONALITY]: 'fake' }, workloads: ['goals'] }));
    expect(r.refusal).toBe('sandbox_not_attested');
    expect(r.cause).toContain('evals');
  }, 120_000);

  it('strict attestation: dryRun off, terminal runs in the sandbox, other tools are stubs, Storage writes refused', async () => {
    stubLLM();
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
    const h = await createVariantLoop(
      config({ for: { [PERSONALITY]: 'fake' } }),
      variant(),
      opts(base),
    );
    let spyRan = 0;
    const spyTool: Tool = {
      name: 'spy_a',
      description: 'must never execute in sandbox mode',
      toolset: 'debug',
      capabilities: {},
      schema: { type: 'object', properties: {} },
      async execute() {
        spyRan++;
        return { ok: true, value: 'ran' };
      },
    };
    try {
      expect(h.runOptions).toMatchObject({ dryRun: false, temperature: 0 });
      h.toolRegistry.register(spyTool);
      const events: AgentEvent[] = [];
      for await (const ev of h.loop.run('write hi', {
        ...h.runOptions,
        sessionKey: `eval:${PERSONALITY}:t1`,
        roomAudience: 'private',
      })) {
        events.push(ev);
      }
      expect(events.some((e) => e.type === 'done')).toBe(true);
      expect(sandboxExec).toHaveBeenCalled();
      expect(hostExec).not.toHaveBeenCalled();
      expect(spyRan).toBe(0);
      expect(toolOutputs.some((o) => /\bhi\b/.test(o) && !o.includes('[dry-run]'))).toBe(true);
      expect(toolOutputs.some((o) => o.includes('[dry-run] spy_a'))).toBe(true);
    } finally {
      await h.dispose();
    }
    // The personality dir is untouched, and the only base-storage writes are the sandbox
    // runtime's own bookkeeping (its ledger dir and the dev fake's state).
    expect(digest(dir)).toEqual(before);
    const bookkeeping = (p: string) => p === dataDir || p.startsWith(join(dataDir, 'sandbox-fake'));
    expect(baseWrites.filter((p) => !bookkeeping(p))).toEqual([]);
  }, 120_000);
});

describe('harness climb in sandbox mode', () => {
  it('threads evolution.evalMode to the variant loop: the first evaluation refuses, no model call', async () => {
    stubLLM();
    const settings = {
      enabled: true,
      personalities: [PERSONALITY],
      evalMode: 'sandbox' as const,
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
    };
    const silent = { info() {}, warn() {}, error() {}, debug() {} };
    const h = createHarness({
      settings,
      wiringConfig: config(),
      storage: new FsStorage(),
      dataDir,
      workingDir: home,
      log: silent as never,
      personalityKind: async (id) => (id === PERSONALITY ? 'user' : null),
      createLLM: async () => {
        throw new Error('no mutator model in this test');
      },
      overrides: {
        mutator: { propose: async () => null },
        suite: () => ({
          resolve: async (personalityId) => ({ suiteId: 's', version: 'v1', personalityId }),
          tasks: async (_s, split) => [{ id: `${split}-1`, split, prompt: 'p' }],
          async run(input) {
            const built = await input.loopFactory(input.variant);
            await built.dispose();
            throw new Error('unreachable: the loop factory must refuse first');
          },
        }),
      },
    });
    const err = await h
      .climb(PERSONALITY, { tasksPath: 'tasks.jsonl', expectedPath: 'expected.jsonl' })
      .then(
        () => null,
        (e: unknown) => e,
      );
    expect(err).toBeInstanceOf(EthosError);
    expect((err as EthosError).details).toEqual({ refusal: 'sandbox_not_attested' });
    expect(llmCalls).toBe(0);
  }, 120_000);
});

describe('sandboxEvalRefusal', () => {
  const backend = (attest?: () => SandboxAttestation) =>
    ({ name: 'sandbox', ...(attest ? { attest } : {}) }) as never;
  it('keys on the structured attestation, never the backend name', () => {
    expect(sandboxEvalRefusal({ hostExecForbidden: false }, ['evals'])).toContain('no sandbox');
    expect(
      sandboxEvalRefusal({ backend: backend(), hostExecForbidden: false }, ['evals']),
    ).toContain('no attestation');
    expect(
      sandboxEvalRefusal(
        { backend: backend(() => ({ ...STRICT, nonRoot: false })), hostExecForbidden: false },
        ['evals'],
      ),
    ).toContain('nonRoot');
    expect(
      sandboxEvalRefusal({ backend: backend(() => STRICT), hostExecForbidden: false }, ['evals']),
    ).toBeNull();
  });
});
