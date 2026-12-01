// Plan 05 Task B2 — a VARIANT arm reads its toolset.yaml, SOUL.md and a skill from the shadow
// list (`MaterializedVariant.shadows`), and the live files stay untouched. Driven through the REAL
// composition root (`createVariantLoop` → `createReplayLoop` → `createAgentLoop`) against a REAL
// personality dir and a loopback stub LLM, the same fixture style as `replay-isolation.test.ts`.
//
// Enforcers (rule 12):
//   - toolset / SOUL / skill come from the shadow ... `OverlayStorage` multi-shadow
//     (extensions/learning-inbox/src/overlay-storage.ts), which is `WiringContext.storage` under
//     `CreateAgentLoopOptions.replay` (build-context.ts:38 → personalities compose.ts:17-18 →
//     registry.ts:1243-1248; loop reads SOUL/skills at build-agent-loop.ts:1266);
//   - no tool executes .............................. `VariantRunOptions.dryRun` →
//     `DefaultToolRegistry.executeParallel` (packages/core/src/tool-registry.ts);
//   - nothing is written ............................ OverlayStorage refuses every write;
//   - the session key is never learned from ......... `eval:` prefix, `LEARNING_EXCLUDED_KEY_PREFIXES`
//     (extensions/learning-inbox/src/cases.ts), minted by `evalWorkspaceKey`.

import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { EvalRunner } from '@ethosagent/eval-harness';
import { serializeLivingSoul } from '@ethosagent/personalities';
import { FsStorage } from '@ethosagent/storage-fs';
import { type AgentEvent, BoundaryError, type Tool, type ToolResult } from '@ethosagent/types';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createVariantLoop } from '../evolution';
import type { WiringConfig } from '../index';

const PERSONALITY = 'varier';
const LIVE_EXPR = 'LIVE-EXPRESSION-ON-DISK voice.\n';
const CORE = 'I am the variant fixture. CORE-SENTINEL-KEEP.\n';
const VARIANT_EXPR = 'VARIANT-EXPRESSION-SHADOW voice.\n';
const LIVE_SKILL =
  '---\nname: live-skill\ndescription: LIVE-SKILL-DESCRIPTION do live things.\n---\n\nLIVE-SKILL-BODY\n';
const VARIANT_SKILL =
  '---\nname: variant-skill\ndescription: VARIANT-SKILL-DESCRIPTION do variant things.\n---\n\nVARIANT-SKILL-BODY\n';

let home: string;
let dataDir: string;
let dir: string;
let server: Server;
let baseUrl: string;
let requests: { system: string; tools: string[]; user: string }[] = [];
const prevEnv: Record<string, string | undefined> = {};

function sse(chunks: unknown[]): string {
  return `${chunks.map((c) => `data: ${JSON.stringify(c)}\n`).join('\n')}\ndata: [DONE]\n\n`;
}
const chunk = (delta: unknown, finish: string | null, usage?: unknown) => ({
  id: 'c',
  object: 'chat.completion.chunk',
  created: 0,
  model: 'gpt-4o',
  choices: [{ index: 0, delta, finish_reason: finish }],
  ...(usage ? { usage } : {}),
});
const TOOL_TURN = sse([
  chunk(
    {
      role: 'assistant',
      tool_calls: [
        { index: 0, id: 'call_a', type: 'function', function: { name: 'spy_a', arguments: '{}' } },
      ],
    },
    null,
  ),
  chunk({}, 'tool_calls', { prompt_tokens: 10, completion_tokens: 5 }),
]);
const MANY_TOOL_TURN = sse([
  chunk(
    {
      role: 'assistant',
      tool_calls: Array.from({ length: 10 }, (_, i) => ({
        index: i,
        id: `call_${i}`,
        type: 'function',
        function: { name: 'spy_a', arguments: '{}' },
      })),
    },
    null,
  ),
  chunk({}, 'tool_calls', { prompt_tokens: 10, completion_tokens: 5 }),
]);
let manyCalls = false;
const TEXT_TURN = sse([
  chunk({ role: 'assistant', content: 'measured' }, null),
  chunk({}, 'stop', { prompt_tokens: 10, completion_tokens: 2 }),
]);

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), 'ethos-variant-isolation-'));
  dataDir = join(home, '.ethos');
  dir = join(dataDir, 'personalities', PERSONALITY);
  mkdirSync(join(dir, 'skills'), { recursive: true });
  writeFileSync(
    join(dir, 'SOUL.md'),
    serializeLivingSoul({ core: CORE, expression: LIVE_EXPR, learningLog: [] }),
  );
  writeFileSync(join(dir, 'config.yaml'), 'name: Varier\ndescription: fixture\nmodel: gpt-4o\n');
  writeFileSync(join(dir, 'toolset.yaml'), '- spy_a\n- spy_b\n');
  writeFileSync(join(dir, 'skills', 'live-skill.md'), LIVE_SKILL);

  for (const key of ['HOME', 'ETHOS_STATE_DIR'] as const) prevEnv[key] = process.env[key];
  process.env.HOME = home;
  process.env.ETHOS_STATE_DIR = dataDir;

  server = createServer((req, res) => {
    const bufs: Buffer[] = [];
    req.on('data', (c: Buffer) => bufs.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(bufs).toString('utf8')) as {
        messages: { role: string; content: unknown }[];
        tools?: { function: { name: string } }[];
      };
      const text = (m: { content: unknown }) =>
        typeof m.content === 'string' ? m.content : JSON.stringify(m.content);
      requests.push({
        system: body.messages
          .filter((m) => m.role === 'system')
          .map(text)
          .join('\n'),
        tools: (body.tools ?? []).map((t) => t.function.name),
        user: body.messages
          .filter((m) => m.role === 'user')
          .map(text)
          .join('\n'),
      });
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(
        JSON.stringify(body.messages).includes('"tool"')
          ? TEXT_TURN
          : manyCalls
            ? MANY_TOOL_TURN
            : TOOL_TURN,
      );
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
});

afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  for (const [k, v] of Object.entries(prevEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(home, { recursive: true, force: true });
});

const config = (): WiringConfig =>
  ({
    provider: 'openai',
    model: 'gpt-4o',
    apiKey: 'sk-dummy',
    baseUrl,
    personality: PERSONALITY,
    memory: 'markdown',
  }) as WiringConfig;

function treeDigest(root: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile())
        out.set(relative(root, p), createHash('sha256').update(readFileSync(p)).digest('hex'));
    }
  };
  walk(root);
  return out;
}

function spy(name: string, onExecute: () => void): Tool {
  return {
    name,
    description: `${name}: a variant must never execute it`,
    toolset: 'debug',
    capabilities: {},
    schema: { type: 'object', properties: {} },
    async execute(): Promise<ToolResult> {
      onExecute();
      return { ok: true, value: 'ran' };
    },
  };
}

const variant = () => ({
  variantId: 'v_test',
  personalityId: PERSONALITY,
  personalityDir: dir,
  shadows: [
    {
      path: join(dir, 'SOUL.md'),
      content: serializeLivingSoul({ core: CORE, expression: VARIANT_EXPR, learningLog: [] }),
    },
    { path: join(dir, 'toolset.yaml'), content: '- spy_a\n' },
    { path: join(dir, 'skills', 'variant-skill.md'), content: VARIANT_SKILL },
    { path: join(dir, 'skills', 'live-skill.md'), content: null },
  ],
});

describe('variant isolation (plan 05 B2)', () => {
  it('reads toolset, SOUL and skills from the shadow; live files untouched; nothing executes', async () => {
    requests = [];
    let executed = 0;
    const live = new Map<string, string>(
      ['SOUL.md', 'toolset.yaml', 'skills/live-skill.md'].map((f) => [
        f,
        readFileSync(join(dir, f), 'utf8'),
      ]),
    );
    const { loop, runOptions, dispose, toolRegistry } = await createVariantLoop(
      config(),
      variant(),
      {
        dataDir,
        workingDir: home,
      },
    );
    try {
      expect(runOptions).toMatchObject({ dryRun: true, temperature: 0 });
      expect(runOptions.dryRunMaxToolCalls).toBe(8);
      toolRegistry.register(spy('spy_a', () => executed++));
      toolRegistry.register(spy('spy_b', () => executed++));
      const before = treeDigest(dataDir);
      const events: AgentEvent[] = [];
      for await (const ev of loop.run('summarise the situation', {
        ...runOptions,
        sessionKey: 'eval:varier:t1',
        roomAudience: 'private',
      })) {
        events.push(ev);
      }
      expect(events.some((e) => e.type === 'done')).toBe(true);
      expect(executed).toBe(0);

      const first = requests[0];
      // toolset.yaml from the shadow: spy_b is gone from the definitions the model saw.
      expect(first?.tools).toContain('spy_a');
      expect(first?.tools).not.toContain('spy_b');
      // SOUL.md from the shadow: new Expression, same Core, no live Expression.
      const system = requests.map((r) => r.system).join('\n');
      expect(system).toContain('VARIANT-EXPRESSION-SHADOW');
      expect(system).toContain('CORE-SENTINEL-KEEP');
      expect(system).not.toContain('LIVE-EXPRESSION-ON-DISK');
      // A created skill is visible (personality skills inline their body), a hidden one is not.
      expect(system).toContain('VARIANT-SKILL-BODY');
      expect(system).not.toContain('LIVE-SKILL-BODY');

      // Live files untouched, nothing written under dataDir.
      const after = treeDigest(dataDir);
      expect([...after.keys()].sort()).toEqual([...before.keys()].sort());
      for (const [p, d] of after) expect(`${p}:${d}`).toBe(`${p}:${before.get(p)}`);
      for (const [f, text] of live) expect(readFileSync(join(dir, f), 'utf8')).toBe(text);
    } finally {
      await dispose();
    }
  }, 120_000);

  it('passes VariantRunOptions through EvalRunner runOptions; the sessionKey starts eval:', async () => {
    requests = [];
    const keys: string[] = [];
    const { loop, runOptions, dispose } = await createVariantLoop(config(), variant(), {
      dataDir,
      workingDir: home,
    });
    try {
      const seen: Record<string, unknown>[] = [];
      const real = loop.run.bind(loop);
      loop.run = ((text: string, opts: Record<string, unknown>) => {
        seen.push(opts);
        if (typeof opts.sessionKey === 'string') keys.push(opts.sessionKey);
        return real(text, opts);
      }) as typeof loop.run;
      const out = join(home, 'eval-out.jsonl');
      const runner = new EvalRunner(loop, {
        concurrency: 1,
        outputPath: out,
        defaultScorer: 'contains',
        storage: new FsStorage(),
        runOptions,
      });
      await runner.run(
        [{ id: 't1', prompt: 'hello', personalityId: PERSONALITY }],
        new Map([['t1', { id: 't1', expected: 'measured' }]]),
      );
      expect(seen[0]).toMatchObject({ dryRun: true, temperature: 0 });
      expect(keys[0]).toMatch(/^eval:/);
    } finally {
      await dispose();
    }
  }, 120_000);

  it('dryRun is forced by the loop: a caller omitting or disabling it still executes nothing', async () => {
    let executed = 0;
    const { loop, dispose, toolRegistry } = await createVariantLoop(config(), variant(), {
      dataDir,
      workingDir: home,
    });
    try {
      toolRegistry.register(spy('spy_a', () => executed++));
      for (const extra of [{}, { dryRun: false }]) {
        requests = [];
        const events: AgentEvent[] = [];
        for await (const ev of loop.run('summarise', {
          ...extra,
          sessionKey: `eval:varier:forced:${JSON.stringify(extra)}`,
          roomAudience: 'private',
        })) {
          events.push(ev);
        }
        expect(events.some((e) => e.type === 'dry_run_summary')).toBe(true);
        expect(executed).toBe(0);
      }
    } finally {
      await dispose();
    }
  }, 120_000);

  it('caps planned tool calls at dryRunMaxToolCalls (8) when the model asks for more', async () => {
    let executed = 0;
    manyCalls = true;
    const { loop, runOptions, dispose, toolRegistry } = await createVariantLoop(
      config(),
      variant(),
      { dataDir, workingDir: home },
    );
    try {
      toolRegistry.register(spy('spy_a', () => executed++));
      let summary: Extract<AgentEvent, { type: 'dry_run_summary' }> | undefined;
      for await (const ev of loop.run('do many things', {
        ...runOptions,
        sessionKey: 'eval:varier:cap',
        roomAudience: 'private',
      })) {
        if (ev.type === 'dry_run_summary') summary = ev;
      }
      expect(executed).toBe(0);
      expect(summary?.plan).toHaveLength(8);
      expect(summary?.capped).toBe(2);
    } finally {
      manyCalls = false;
      await dispose();
    }
  }, 120_000);

  it('refuses a shadow outside the personality dir', async () => {
    for (const path of [
      join(dataDir, 'config.yaml'),
      `${dir}-evil/SOUL.md`,
      join(dir, '..', 'x'),
    ]) {
      await expect(
        createVariantLoop(
          config(),
          { ...variant(), shadows: [{ path, content: 'x' }] },
          { dataDir, workingDir: home },
        ),
      ).rejects.toBeInstanceOf(BoundaryError);
    }
  });
});
