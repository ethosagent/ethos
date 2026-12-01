import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serializeLivingSoul } from '@ethosagent/personalities';
import type { Storage } from '@ethosagent/types';
import type { Harness } from '@ethosagent/wiring';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadRequiredConfig } from '../../managed-mode';
import { runHarness, runHarnessCommand } from '../harness';

// Plan 05 Task E5: `ethos harness run`. Unit half over a fake `Harness`; end-to-end half over the
// real composition against a temp ETHOS_STATE_DIR and a loopback OpenAI-compatible server that
// plays both the agent and the mutator (fixture shared in spirit with harness.test.ts).

const guard = vi.hoisted(() => ({ dir: null as string | null, blocked: [] as string[] }));
vi.mock('../../wiring', async (orig) => {
  const actual = await orig<typeof import('../../wiring')>();
  return {
    ...actual,
    getStorage: (): Storage =>
      new Proxy(actual.getStorage(), {
        get(target, prop) {
          const v = Reflect.get(target, prop, target);
          if (typeof v !== 'function') return v;
          const mutating = /^(write|append|remove|rename|mkdir|copy|move|truncate)/.test(
            String(prop),
          );
          return async (...args: unknown[]) => {
            if (mutating && guard.dir) {
              const hit = args.find(
                (a) => typeof a === 'string' && a.startsWith(guard.dir as string),
              );
              if (hit) {
                guard.blocked.push(`${String(prop)} ${hit}`);
                throw new Error(`guarded: ${String(prop)} under personalities/: ${hit}`);
              }
            }
            return (v as (...a: unknown[]) => unknown).apply(target, args);
          };
        },
      }),
  };
});

const out: string[] = [];
const io = { out: (l: string) => void out.push(l) };
beforeEach(() => {
  out.length = 0;
});

function fakeHarness(over: Partial<Harness>): Harness {
  return over as Harness;
}

const SUMMARY = {
  runId: 'r',
  seed: 2718281828,
  personalityId: 'coder',
  epoch: 0,
  rootId: 'a'.repeat(64),
  contextHash: 'c',
  suiteVersion: 'v',
  trainTasks: 4,
  rootAlpha: 0.25,
  bestId: 'b'.repeat(64),
  bestAlpha: 1,
  generations: [
    {
      n: 1,
      parentId: 'a'.repeat(64),
      childId: 'b'.repeat(64),
      outcome: 'admitted' as const,
      alpha: 1,
      parentAlpha: 0.25,
      reason: 'better',
    },
  ],
  stopReason: 'generations' as const,
  costUsd: 0.5,
  mutatorCostUsd: 0.01,
  heldout: null,
  contenders: [] as Array<{
    variantId: string;
    liveVariantId: string;
    wins: boolean;
    reasons: string[];
    notes: string[];
    candidateMean: number;
    liveMean: number;
    n: number;
    hint?: string;
  }>,
  reanchored: [] as string[],
};

const contender = (id: string, wins: boolean, reasons: string[], notes: string[]) => ({
  variantId: id.repeat(64),
  liveVariantId: 'a'.repeat(64),
  wins,
  reasons,
  notes,
  candidateMean: wins ? 0.9 : 0.8,
  liveMean: 0.5,
  n: 10,
});

describe('runHarnessCommand run', () => {
  it('passes --seed, prints per-generation rows and the contenders with their reasons, never sends', async () => {
    const send = vi.fn();
    const run = vi.fn(async () => ({
      ...SUMMARY,
      contenders: [
        contender('b', true, [], ['unverified held-out']),
        contender('c', false, ['unverified'], []),
      ],
    }));
    const code = await runHarnessCommand(
      [
        'run',
        'coder',
        '--tasks',
        't.jsonl',
        '--expected',
        'e.jsonl',
        '--generations',
        '2',
        '--seed',
        '7',
      ],
      fakeHarness({ run, send }),
      io,
    );
    expect(code).toBe(0);
    expect(run).toHaveBeenCalledWith(
      'coder',
      expect.objectContaining({ tasksPath: 't.jsonl', generations: 2, seed: 7 }),
    );
    const text = out.join('\n');
    expect(text).toContain('harness run');
    expect(text).toContain('admitted');
    expect(text).toMatch(/bbbbbbbbbb WIN 0\.900 vs live 0\.500 \(unverified held-out\)/);
    expect(text).toMatch(/cccccccccc no win 0\.800 vs live 0\.500 \(unverified\)/);
    expect(text).toContain('Nothing was written or submitted');
    expect(send).not.toHaveBeenCalled();
  });

  it('prints the seed, and the unverified hint under a contender that fails only on verified share', async () => {
    const hint =
      "held-out tasks are unverified; set evolution.heldout.minVerifiedShare: 0 to allow unverified promotions (digest will say 'unverified held-out')";
    const summary = {
      ...SUMMARY,
      contenders: [{ ...contender('c', false, ['unverified'], []), hint }],
    };
    await runHarnessCommand(
      ['run', 'coder', '--tasks', 't', '--expected', 'e'],
      fakeHarness({ run: async () => summary }),
      io,
    );
    const text = out.join('\n');
    expect(text).toContain('seed 2718281828');
    expect(text).toContain(hint);

    const stdout: string[] = [];
    const spy = vi.spyOn(process.stdout, 'write').mockImplementation(((c: string) => {
      stdout.push(String(c));
      return true;
    }) as never);
    try {
      await runHarnessCommand(
        ['run', 'coder', '--tasks', 't', '--expected', 'e', '--json'],
        fakeHarness({ run: async () => summary }),
        io,
      );
    } finally {
      spy.mockRestore();
    }
    const doc = JSON.parse(stdout.join(''));
    expect(doc.seed).toBe(2718281828);
    expect(doc.contenders[0].hint).toBe(hint);
  });

  it('--json prints one document and a bad --seed is INVALID_INPUT', async () => {
    const stdout: string[] = [];
    const spy = vi.spyOn(process.stdout, 'write').mockImplementation(((c: string) => {
      stdout.push(String(c));
      return true;
    }) as never);
    try {
      await runHarnessCommand(
        ['run', 'coder', '--tasks', 't', '--expected', 'e', '--json'],
        fakeHarness({ run: async () => SUMMARY }),
        io,
      );
    } finally {
      spy.mockRestore();
    }
    expect(JSON.parse(stdout.join(''))).toMatchObject({ ok: true, contenders: [], reanchored: [] });
    expect(out).toEqual([]);
    await expect(
      runHarnessCommand(
        ['run', 'coder', '--tasks', 't', '--expected', 'e', '--seed', 'x'],
        fakeHarness({}),
        io,
      ),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(runHarnessCommand(['run', 'coder'], fakeHarness({}), io)).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    });
  });

  it.each([
    ['error', 1],
    ['aborted', 130],
    ['patience', 0],
  ] as const)('stop %s exits %i', async (stopReason, code) => {
    expect(
      await runHarnessCommand(
        ['run', 'coder', '--tasks', 't', '--expected', 'e'],
        fakeHarness({ run: async () => ({ ...SUMMARY, stopReason }) }),
        io,
      ),
    ).toBe(code);
  });
});

// ---------------------------------------------------------------------------------------------

const SOUL = serializeLivingSoul({ core: 'Core.\n', expression: 'Be plain.\n', learningLog: [] });
const MUTATED = 'WOW-VOICE answer exactly right.\n';

let home: string;
let server: Server;
let baseUrl: string;
const prev: Record<string, string | undefined> = {};
let mutatorCalls = 0;

const sse = (content: string) =>
  `data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', created: 0, model: 'gpt-4o', choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: null }] })}\n\n` +
  `data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', created: 0, model: 'gpt-4o', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5 } })}\n\ndata: [DONE]\n\n`;

beforeAll(async () => {
  server = createServer((req, res) => {
    const bufs: Buffer[] = [];
    req.on('data', (c: Buffer) => bufs.push(c));
    req.on('end', () => {
      const body = JSON.stringify(JSON.parse(Buffer.concat(bufs).toString('utf8')));
      let reply: string;
      if (body.includes('Propose exactly ONE change')) {
        mutatorCalls++;
        reply = JSON.stringify({
          kind: 'expression.rewrite',
          text: MUTATED,
          rationale: 'sound sure',
        });
      } else {
        reply = body.includes('WOW-VOICE') ? 'right' : 'wrong';
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(sse(reply));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
});
afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
});

function setupHome(evolution: string[]): string {
  home = mkdtempSync(join(tmpdir(), 'ethos-harness-run-'));
  const dir = join(home, 'personalities', 'coder');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'SOUL.md'), SOUL);
  writeFileSync(join(dir, 'toolset.yaml'), '- read_file\n');
  writeFileSync(join(dir, 'config.yaml'), 'name: Coder\ndescription: fixture\nmodel: gpt-4o\n');
  writeFileSync(
    join(home, 'config.yaml'),
    `${[
      'schemaVersion: 1',
      'provider: openai',
      'model: gpt-4o',
      'apiKey: sk-dummy',
      `baseUrl: ${baseUrl}`,
      'personality: coder',
      'memory: markdown',
      ...evolution,
    ].join('\n')}\n`,
  );
  const ids = ['t1', 't2', 't3', 't4', 't5', 't6'];
  writeFileSync(
    join(home, 'tasks.jsonl'),
    `${ids.map((id) => JSON.stringify({ id, prompt: `question ${id}` })).join('\n')}\n`,
  );
  writeFileSync(
    join(home, 'expected.jsonl'),
    `${ids.map((id) => JSON.stringify({ id, expected: 'right', match: 'contains' })).join('\n')}\n`,
  );
  for (const k of ['HOME', 'ETHOS_STATE_DIR'] as const) prev[k] = process.env[k];
  process.env.HOME = home;
  process.env.ETHOS_STATE_DIR = home;
  return home;
}

afterEach(() => {
  vi.restoreAllMocks();
  guard.dir = null;
  for (const [k, v] of Object.entries(prev)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  if (home) rmSync(home, { recursive: true, force: true });
});

describe('ethos harness run end to end', () => {
  it('run --generations 2: DGM parents, admission reason, held-out; live files unchanged, nothing sent', async () => {
    setupHome([
      'evolution.enabled: true',
      'evolution.personalities: coder',
      'evolution.heldout.minVerifiedShare: 0',
    ]);
    const cfg = await loadRequiredConfig();
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => void lines.push(a.join(' ')));
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const liveDir = join(home, 'personalities', 'coder');
    const hashTree = (): Record<string, string> =>
      Object.fromEntries(
        readdirSync(liveDir, { recursive: true, withFileTypes: true })
          .filter((e) => e.isFile())
          .map((e) => {
            const f = join(e.parentPath, e.name);
            return [f, createHash('sha256').update(readFileSync(f)).digest('hex')];
          })
          .sort(),
      );
    const before = hashTree();
    guard.dir = `${join(home, 'personalities')}/`;
    guard.blocked.length = 0;
    const calls = mutatorCalls;

    await runHarness(
      [
        'run',
        'coder',
        '--tasks',
        join(home, 'tasks.jsonl'),
        '--expected',
        join(home, 'expected.jsonl'),
        '--generations',
        '2',
        '--budget',
        '5',
        '--seed',
        '3',
      ],
      cfg,
    );
    expect(mutatorCalls).toBeGreaterThan(calls);
    expect(guard.blocked).toEqual([]);
    expect(hashTree()).toEqual(before);
    const text = lines.join('\n');
    expect(text).toContain('harness run');
    expect(text).toMatch(/admitted .*better/);
    expect(text).toContain('Nothing was written or submitted');

    // O1: a run never submits. The inbox has no candidate and the tree shows nothing pending.
    lines.length = 0;
    await runHarness(['tree', 'coder'], cfg);
    expect(lines.join('\n')).not.toMatch(/pending/);
    const learning = readdirSync(join(home, 'learning'));
    expect(learning.includes('candidates')).toBe(false);
    expect(readFileSync(join(liveDir, 'SOUL.md'), 'utf8')).toBe(SOUL);
  }, 60_000);
});
