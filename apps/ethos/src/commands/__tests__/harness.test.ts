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

// Plan 05 Task C5. Unit half: `runHarnessCommand` over a fake `Harness` (parsing, tables, --json,
// refusals surfaced). End-to-end half: the real composition (`runHarness`) against a temp
// ETHOS_STATE_DIR, a real user personality, a tiny JSONL eval file and a loopback OpenAI-compatible
// server that plays both the agent and the mutator.

// Every Storage the CLI composition obtains is wrapped: while `guard.dir` is set, any mutating call
// naming a path under it throws, so a climb that tried to write a live personality would fail loudly.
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

function fakeHarness(over: Partial<Harness> = {}): Harness {
  const nope = async () => {
    throw new Error('unexpected call');
  };
  return {
    init: nope,
    climb: nope,
    status: nope,
    tree: nope,
    show: nope,
    diff: nope,
    close() {},
    ...over,
  } as Harness;
}

const out: string[] = [];
const io = { out: (l: string) => void out.push(l) };
beforeEach(() => {
  out.length = 0;
});

const SUMMARY = {
  runId: 'r',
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
      reason: null,
    },
  ],
  stopReason: 'generations' as const,
  costUsd: 0.5,
  mutatorCostUsd: 0.01,
  heldout: null,
};

describe('runHarnessCommand', () => {
  it('climb passes flags through and prints a table', async () => {
    const climb = vi.fn(async () => SUMMARY);
    const code = await runHarnessCommand(
      [
        'climb',
        'coder',
        '--tasks',
        't.jsonl',
        '--expected',
        'e.jsonl',
        '--generations',
        '3',
        '--budget',
        '2',
      ],
      fakeHarness({ climb }),
      io,
    );
    expect(code).toBe(0);
    expect(climb).toHaveBeenCalledWith(
      'coder',
      expect.objectContaining({
        tasksPath: 't.jsonl',
        expectedPath: 'e.jsonl',
        generations: 3,
        budgetUsd: 2,
      }),
    );
    const text = out.join('\n');
    expect(text).toContain('gen  parent');
    expect(text).toContain('admitted');
    expect(text).toContain('Nothing was written to the live personality');
  });

  it('climb --json prints one document', async () => {
    const stdout: string[] = [];
    const spy = vi.spyOn(process.stdout, 'write').mockImplementation(((c: string) => {
      stdout.push(String(c));
      return true;
    }) as never);
    try {
      await runHarnessCommand(
        ['climb', 'coder', '--tasks', 't', '--expected', 'e', '--json'],
        fakeHarness({ climb: async () => SUMMARY }),
        io,
      );
    } finally {
      spy.mockRestore();
    }
    const doc = JSON.parse(stdout.join(''));
    expect(doc.ok).toBe(true);
    expect(doc.bestId).toBe('b'.repeat(64));
    expect(out).toEqual([]);
  });

  it('tree prints indented lineage with status and alpha', async () => {
    const node = (id: string, depth: number, status: string, alpha: number | null) => ({
      id: id.repeat(64),
      parentId: null,
      depth,
      status,
      statusReason: null,
      epoch: 0,
      opKind: depth ? 'expression.rewrite' : null,
      alpha,
      promotionState: 'none',
      live: depth === 0,
    });
    await runHarnessCommand(
      ['tree', 'coder'],
      fakeHarness({
        tree: async () => ({
          personalityId: 'coder',
          nodes: [node('a', 0, 'root', 0.25), node('b', 1, 'admitted', 0.75)] as never,
        }),
      }),
      io,
    );
    expect(out[0]).toMatch(/^aaaaaaaaaa root alpha 0\.250 \*live\*$/);
    expect(out[1]).toMatch(/^ {2}bbbbbbbbbb admitted expression\.rewrite alpha 0\.750$/);
  });

  it('diff renders a unified diff', async () => {
    await runHarnessCommand(
      ['diff', 'bbbbbbbb'],
      fakeHarness({
        diff: async () => ({
          a: 'a'.repeat(64),
          b: 'b'.repeat(64),
          changed: ['SOUL.md'],
          files: [{ path: 'SOUL.md', before: 'one\n', after: 'two\n' }],
        }),
      }),
      io,
    );
    const text = out.join('\n');
    expect(text).toContain('-one');
    expect(text).toContain('+two');
  });

  it('diff renders a new (empty-before) file and a missing final newline correctly', async () => {
    await runHarnessCommand(
      ['diff', 'bbbbbbbb'],
      fakeHarness({
        diff: async () => ({
          a: 'a'.repeat(64),
          b: 'b'.repeat(64),
          changed: ['skills/new.md', 'SOUL.md'],
          files: [
            { path: 'skills/new.md', before: null, after: 'hello\n' },
            { path: 'SOUL.md', before: 'one\n', after: 'one' },
          ],
        }),
      }),
      io,
    );
    const text = out.join('\n');
    expect(text).toContain('@@ -0,0 +1,1 @@');
    expect(text).toContain('+hello');
    expect(text).toContain('\\ No newline at end of file');
    expect(text).not.toContain('@@ -1,0');
  });

  it.each([
    ['error', 1],
    ['aborted', 130],
    ['generations', 0],
    ['budget', 0],
  ] as const)('climb stop %s exits %i and --json is unchanged', async (stopReason, code) => {
    const climb = async () => ({ ...SUMMARY, stopReason });
    expect(
      await runHarnessCommand(
        ['climb', 'coder', '--tasks', 't', '--expected', 'e'],
        fakeHarness({ climb }),
        io,
      ),
    ).toBe(code);
    const stdout: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation(((c: string) => {
      stdout.push(String(c));
      return true;
    }) as never);
    expect(
      await runHarnessCommand(
        ['climb', 'coder', '--tasks', 't', '--expected', 'e', '--json'],
        fakeHarness({ climb }),
        io,
      ),
    ).toBe(code);
    expect(JSON.parse(stdout.join(''))).toMatchObject({ ok: true, stopReason });
  });

  it('send submits the variant and prints the approve command (plan 05 D4)', async () => {
    const send = vi.fn(async () => ({
      candidateId: 'c-1',
      variantId: 'v'.repeat(64),
      personalityId: 'coder',
      files: ['SOUL.md'],
      approve: 'ethos learning approve c-1 --override "held-out win recorded by ethos harness"',
    }));
    expect(
      await runHarnessCommand(
        ['send', 'vvvvvvvv', '--tasks', 't.jsonl', '--expected', 'e.jsonl'],
        fakeHarness({ send }),
        io,
      ),
    ).toBe(0);
    expect(send).toHaveBeenCalledWith('vvvvvvvv', {
      tasksPath: 't.jsonl',
      expectedPath: 'e.jsonl',
    });
    const text = out.join('\n');
    expect(text).toContain('submitted variant vvvvvvvvvv as candidate c-1');
    expect(text).toContain('SOUL.md');
    expect(text).toContain('Nothing was written to the live personality');
    expect(text).toContain('ethos learning approve c-1 --override');
  });

  it('restore passes personality and variant and prints the approve command', async () => {
    const restore = vi.fn(async () => ({
      candidateId: 'c-2',
      variantId: 'r'.repeat(64),
      personalityId: 'coder',
      files: ['SOUL.md', 'toolset.yaml'],
      approve: `ethos learning approve c-2 --override "restore ancestor ${'r'.repeat(64)}"`,
    }));
    expect(
      await runHarnessCommand(
        ['restore', 'coder', 'rrrrrrrr', '--json'],
        fakeHarness({ restore }),
        io,
      ),
    ).toBe(0);
    expect(restore).toHaveBeenCalledWith('coder', 'rrrrrrrr');
    await expect(
      runHarnessCommand(['restore', 'coder'], fakeHarness({ restore }), io),
    ).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    });
    await expect(runHarnessCommand(['send'], fakeHarness(), io)).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    });
  });

  it('usage errors are INVALID_INPUT EthosErrors', async () => {
    await expect(runHarnessCommand(['climb', 'coder'], fakeHarness(), io)).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    });
    await expect(
      runHarnessCommand(
        ['climb', 'coder', '--tasks', 'a', '--expected', 'b', '--generations', '0'],
        fakeHarness(),
        io,
      ),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(runHarnessCommand(['bogus'], fakeHarness(), io)).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    });
    await expect(runHarnessCommand(['init'], fakeHarness(), io)).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    });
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
  home = mkdtempSync(join(tmpdir(), 'ethos-harness-cli-'));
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

async function config() {
  return loadRequiredConfig();
}

describe('ethos harness end to end', () => {
  it('refuses when evolution.enabled is false', async () => {
    setupHome([]);
    await expect(runHarness(['init', 'coder'], await config())).rejects.toMatchObject({
      code: 'CONFIG_INVALID',
    });
  });

  it('refuses a built-in personality with a duplicate hint', async () => {
    setupHome(['evolution.enabled: true', 'evolution.personalities: researcher']);
    await expect(runHarness(['init', 'researcher'], await config())).rejects.toMatchObject({
      code: 'PERSONALITY_READ_ONLY',
      action: expect.stringContaining('ethos personality duplicate'),
    });
  });

  it('init, climb, status, tree, show and diff over a real archive; live files untouched', async () => {
    setupHome([
      'evolution.enabled: true',
      'evolution.personalities: coder',
      'evolution.maxGenerations: 1',
    ]);
    const cfg = await config();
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
    expect(Object.keys(before).length).toBeGreaterThan(0);
    guard.dir = `${join(home, 'personalities')}/`;
    guard.blocked.length = 0;

    await runHarness(['init', 'coder'], cfg);
    await runHarness(
      [
        'climb',
        'coder',
        '--tasks',
        join(home, 'tasks.jsonl'),
        '--expected',
        join(home, 'expected.jsonl'),
        '--generations',
        '1',
        '--budget',
        '5',
      ],
      cfg,
    );
    expect(mutatorCalls).toBeGreaterThan(0);
    expect(guard.blocked).toEqual([]);
    // The guard is live: a write under personalities/ through the same Storage throws.
    const { getStorage } = await import('../../wiring');
    await expect(getStorage().write(join(liveDir, 'SOUL.md'), 'x')).rejects.toThrow(/guarded/);
    guard.blocked.length = 0;
    expect(hashTree()).toEqual(before);
    const text = lines.join('\n');
    expect(text).toContain('admitted');
    expect(text).toContain('held-out:');

    lines.length = 0;
    await runHarness(['tree', 'coder'], cfg);
    expect(lines.join('\n')).toMatch(/admitted expression\.rewrite alpha 1\.000/);
    const childPrefix = /^\s+(\w{10}) admitted/m.exec(lines.join('\n'))?.[1] ?? '';
    expect(childPrefix).toHaveLength(10);

    lines.length = 0;
    await runHarness(['diff', childPrefix], cfg);
    expect(lines.join('\n')).toContain('+WOW-VOICE');

    expect(readFileSync(join(home, 'personalities', 'coder', 'SOUL.md'), 'utf8')).toBe(SOUL);
  }, 60_000);
});
