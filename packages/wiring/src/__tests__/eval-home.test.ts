// D5 / D8.2 — an eval attempt owns its home: snapshot, fixture, seed memory,
// sessions.db, and markdown memory. Driven through the real composition root
// (`createEvalLoop` → `createAgentLoop`) with the operator's tree beside it.

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DefaultHookRegistry } from '@ethosagent/core';
import type { LoadedTask } from '@ethosagent/eval-harness';
import { FsStorage } from '@ethosagent/storage-fs';
import type { AgentEvent, ExecutionBackendConfig, Logger } from '@ethosagent/types';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  createEvalLoop,
  evalWiringConfig,
  prepareEvalHome,
  snapshotPersonality,
} from '../eval-suite';
import { createAgentLoop, type WiringConfig as LoopConfig } from '../index';

vi.mock('@ethosagent/execution-docker', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@ethosagent/execution-docker')>();
  class RecordingDockerBackend extends actual.DockerExecutionBackend {
    readonly constructedWith: ExecutionBackendConfig;
    constructor(ctx: ConstructorParameters<typeof actual.DockerExecutionBackend>[0]) {
      super(ctx);
      this.constructedWith = ctx.config;
    }
  }
  return { ...actual, DockerExecutionBackend: RecordingDockerBackend };
});

const PERSONALITY = 'eval-fixture';
const TASK_IMAGE = `ghcr.io/ethos/eval-node24@sha256:${'a'.repeat(64)}`;
const IMAGE = `mirror.gcr.io/library/node@sha256:${'c'.repeat(64)}`;

let outerHome: string;
let operatorDataDir: string;
let operatorStorage: FsStorage;
let server: Server;
let baseUrl: string;
const prevEnv: Record<string, string | undefined> = {};
const assemblyDurations: string[] = [];

function sessionRowCount(dbPath: string): number {
  if (!existsSync(dbPath)) return 0;
  const db = new DatabaseSync(dbPath);
  try {
    const row = db.prepare('SELECT COUNT(*) AS n FROM sessions').get();
    if (row === undefined || typeof row !== 'object' || row === null || !('n' in row)) {
      throw new Error('sessions count query returned unexpected row');
    }
    const n = row.n;
    if (typeof n !== 'number') throw new Error('sessions count is not a number');
    return n;
  } finally {
    db.close();
  }
}

function sseToolMemoryWrite(): string {
  const chunks = [
    {
      id: 'chatcmpl-eval',
      object: 'chat.completion.chunk',
      created: 0,
      model: 'gpt-4o',
      choices: [
        {
          index: 0,
          delta: {
            role: 'assistant',
            tool_calls: [
              {
                index: 0,
                id: 'call_mem',
                type: 'function',
                function: {
                  name: 'memory_write',
                  arguments: JSON.stringify({
                    store: 'memory',
                    action: 'add',
                    content: 'EVAL-ONLY-MEMORY-BYTES',
                  }),
                },
              },
            ],
          },
          finish_reason: null,
        },
      ],
    },
    {
      id: 'chatcmpl-eval',
      object: 'chat.completion.chunk',
      created: 0,
      model: 'gpt-4o',
      choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
      usage: { prompt_tokens: 10, completion_tokens: 5 },
    },
  ];
  return `${chunks.map((c) => `data: ${JSON.stringify(c)}\n`).join('\n')}\ndata: [DONE]\n\n`;
}

function loadTask(): LoadedTask {
  const dir = join(outerHome, 'task-dir');
  return {
    manifest: {
      schemaVersion: 1,
      id: `${PERSONALITY}/tool-calling/eval-home`,
      personality: PERSONALITY,
      category: 'tool-calling',
      difficulty: 'easy',
      input: { prompt: 'remember nothing' },
      env: {
        image: TASK_IMAGE,
        network: 'none',
        memoryMb: 512,
        cpu: 1,
        timeoutSec: 120,
      },
      checker: { kind: 'answer', run: 'true' },
      budget: { maxCostUsd: 0.1, maxToolCalls: 4 },
      source: { kind: 'authored' },
    },
    dir,
    split: 'train',
    hasChecker: true,
    hasSolution: false,
    taskYaml: 'stub',
  };
}

function operatorConfig(): LoopConfig {
  return {
    provider: 'openai-compat',
    model: 'gpt-4o',
    baseUrl: `${baseUrl}/v1`,
    apiKey: 'sk-eval',
    personality: PERSONALITY,
    memory: 'markdown',
    execution: { docker: { image: IMAGE } },
    secretsResolver: {
      get: async () => null,
      set: async () => {},
      delete: async () => {},
      list: async () => [],
    },
  };
}

function vaultOperatorConfig(): LoopConfig {
  const vaultRoot = join(outerHome, 'vault');
  mkdirSync(vaultRoot, { recursive: true });
  return {
    ...operatorConfig(),
    memory: 'vault',
    memoryVault: { path: vaultRoot },
  };
}

beforeAll(async () => {
  outerHome = mkdtempSync(join(tmpdir(), 'ethos-eval-home-'));
  operatorDataDir = join(outerHome, 'operator', '.ethos');
  operatorStorage = new FsStorage();
  const personalityDir = join(operatorDataDir, 'personalities', PERSONALITY);
  mkdirSync(personalityDir, { recursive: true });
  writeFileSync(join(personalityDir, 'SOUL.md'), 'Eval fixture soul.\n');
  writeFileSync(join(personalityDir, 'toolset.yaml'), '- memory_write\n- terminal\n');
  writeFileSync(join(personalityDir, 'config.yaml'), 'name: EvalFixture\n');
  writeFileSync(join(personalityDir, 'MEMORY.md'), 'OPERATOR-MEMORY-NEVER-COPIED\n');
  const fixtureDir = join(outerHome, 'fixture');
  mkdirSync(fixtureDir, { recursive: true });
  writeFileSync(join(fixtureDir, 'hello.txt'), 'fixture-body\n');
  writeFileSync(join(fixtureDir, 'MEMORY.md'), 'SEED-FROM-FIXTURE\n');

  for (const key of ['HOME', 'ETHOS_STATE_DIR'] as const) prevEnv[key] = process.env[key];
  process.env.HOME = join(outerHome, 'operator');
  process.env.ETHOS_STATE_DIR = operatorDataDir;

  await new Promise<void>((resolve) => {
    server = createServer((req, res) => {
      if (req.method === 'POST' && req.url?.endsWith('/chat/completions')) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end(sseToolMemoryWrite());
        return;
      }
      res.writeHead(404);
      res.end();
    });
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  if (addr === null || typeof addr === 'string') throw new Error('stub listen failed');
  baseUrl = `http://127.0.0.1:${(addr as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
  for (const [key, value] of Object.entries(prevEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(outerHome, { recursive: true, force: true });
});

describe('eval home (D5)', () => {
  it('holds snapshot, fixture, seed memory; not operator memory', async () => {
    const snap = await snapshotPersonality(operatorStorage, operatorDataDir, PERSONALITY);
    const fixtureDir = join(outerHome, 'fixture');
    const runDir = join(operatorDataDir, 'evals', 'homes', 'run-1');
    const home = await prepareEvalHome(operatorStorage, runDir, 'attempt-a', snap, fixtureDir, [
      'MEMORY.md',
    ]);
    try {
      expect(
        await operatorStorage.read(join(home.root, 'personalities', PERSONALITY, 'SOUL.md')),
      ).toBe('Eval fixture soul.\n');
      expect(await operatorStorage.read(join(home.root, 'workspace', 'hello.txt'))).toBe(
        'fixture-body\n',
      );
      expect(
        await operatorStorage.read(join(home.root, 'personalities', PERSONALITY, 'MEMORY.md')),
      ).toBe('SEED-FROM-FIXTURE\n');
      expect(
        await operatorStorage.read(join(home.root, 'personalities', PERSONALITY, 'MEMORY.md')),
      ).not.toContain('OPERATOR-MEMORY-NEVER-COPIED');
      expect(home.personalityHash).toBe(snap.hash);
    } finally {
      await home.dispose();
    }
  });

  it('personalityHash is stable and changes when SOUL.md changes', async () => {
    const first = await snapshotPersonality(operatorStorage, operatorDataDir, PERSONALITY);
    const second = await snapshotPersonality(operatorStorage, operatorDataDir, PERSONALITY);
    expect(second.hash).toBe(first.hash);

    const soulPath = join(operatorDataDir, 'personalities', PERSONALITY, 'SOUL.md');
    const before = await operatorStorage.read(soulPath);
    await operatorStorage.write(soulPath, `${before ?? ''}changed\n`);
    const third = await snapshotPersonality(operatorStorage, operatorDataDir, PERSONALITY);
    expect(third.hash).not.toBe(first.hash);

    const sorted = [...third.files.keys()].sort();
    const digest = createHash('sha256');
    for (const path of sorted) {
      digest.update(path);
      digest.update(third.files.get(path) ?? '');
    }
    expect(third.hash).toBe(digest.digest('hex'));
    await operatorStorage.write(soulPath, before ?? 'Eval fixture soul.\n');
  });

  it('copies fixture bytes including 0xff without UTF-8 mangling', async () => {
    const fixtureDir = join(outerHome, 'fixture-binary');
    mkdirSync(fixtureDir, { recursive: true });
    const blob = Buffer.from([0x41, 0xff, 0x42]);
    writeFileSync(join(fixtureDir, 'blob.bin'), blob);
    const snap = await snapshotPersonality(operatorStorage, operatorDataDir, PERSONALITY);
    const runDir = join(operatorDataDir, 'evals', 'homes', 'run-binary');
    const home = await prepareEvalHome(
      operatorStorage,
      runDir,
      'attempt-bin',
      snap,
      fixtureDir,
      [],
    );
    try {
      const roundTrip = await operatorStorage.readBytes(join(home.root, 'workspace', 'blob.bin'));
      expect(roundTrip).not.toBeNull();
      expect(roundTrip === null ? [] : [...roundTrip]).toEqual([...blob]);
    } finally {
      await home.dispose();
    }
  });

  it('refuses absolute seedMemory paths', async () => {
    const snap = await snapshotPersonality(operatorStorage, operatorDataDir, PERSONALITY);
    const fixtureDir = join(outerHome, 'fixture');
    await expect(
      prepareEvalHome(
        operatorStorage,
        join(operatorDataDir, 'evals', 'homes', 'bad-seed'),
        'a1',
        snap,
        fixtureDir,
        ['/MEMORY.md'],
      ),
    ).rejects.toThrow(/relative/);
  });

  it('refuses seedMemory paths with ..', async () => {
    const snap = await snapshotPersonality(operatorStorage, operatorDataDir, PERSONALITY);
    const fixtureDir = join(outerHome, 'fixture');
    await expect(
      prepareEvalHome(
        operatorStorage,
        join(operatorDataDir, 'evals', 'homes', 'bad-seed'),
        'a2',
        snap,
        fixtureDir,
        ['../MEMORY.md'],
      ),
    ).rejects.toThrow(/\.\./);
  });
});

describe('createEvalLoop', () => {
  async function openHome() {
    const snap = await snapshotPersonality(operatorStorage, operatorDataDir, PERSONALITY);
    const runDir = join(operatorDataDir, 'evals', 'homes', 'run-loop');
    return prepareEvalHome(
      operatorStorage,
      runDir,
      `attempt-${Date.now()}`,
      snap,
      join(outerHome, 'fixture'),
      [],
    );
  }

  const loopOpts = { disableDocker: true as const };

  it('writes sessions into the home and leaves the operator sessions.db unchanged', async () => {
    const home = await openHome();
    const operatorDb = join(operatorDataDir, 'sessions.db');
    const operatorRuntime = await createAgentLoop(operatorConfig(), {
      dataDir: operatorDataDir,
      workingDir: join(outerHome, 'operator'),
      disableDocker: true,
      profile: 'cli',
    });
    try {
      for await (const _ of operatorRuntime.loop.run('prime operator sessions', {
        sessionKey: 'cli:operator-prime',
        personalityId: PERSONALITY,
      })) {
        // drain
      }
    } finally {
      await operatorRuntime.dispose();
    }
    const countBeforeEval = sessionRowCount(operatorDb);
    expect(countBeforeEval).toBeGreaterThan(0);

    const runtime = await createEvalLoop(operatorConfig(), home, loadTask(), loopOpts);
    try {
      const events: AgentEvent[] = [];
      for await (const ev of runtime.loop.run('hello', {
        sessionKey: 'eval:tool-calling/eval-home:0',
        personalityId: PERSONALITY,
        roomAudience: 'private',
      })) {
        events.push(ev);
      }
      expect(events.some((e) => e.type === 'done')).toBe(true);
      expect(sessionRowCount(join(home.root, 'sessions.db'))).toBeGreaterThan(0);
      expect(sessionRowCount(operatorDb)).toBe(countBeforeEval);
    } finally {
      await runtime.dispose();
      await home.dispose();
    }
  });

  it('routes memory_write into the eval home only', async () => {
    const home = await openHome();
    const operatorMemory = join(operatorDataDir, 'personalities', PERSONALITY, 'MEMORY.md');
    const beforeOperator = await operatorStorage.read(operatorMemory);

    const runtime = await createEvalLoop(operatorConfig(), home, loadTask(), loopOpts);
    try {
      for await (const _ of runtime.loop.run('remember', {
        sessionKey: 'eval:tool-calling/eval-home:1',
        personalityId: PERSONALITY,
        roomAudience: 'private',
      })) {
        // drain
      }
      const homeMemory = await operatorStorage.read(
        join(home.root, 'personalities', PERSONALITY, 'MEMORY.md'),
      );
      expect(homeMemory).toContain('EVAL-ONLY-MEMORY-BYTES');
      expect(await operatorStorage.read(operatorMemory)).toBe(beforeOperator);
    } finally {
      await runtime.dispose();
      await home.dispose();
    }
  });

  it('dispose removes the home tree', async () => {
    const home = await openHome();
    const root = home.root;
    expect(await operatorStorage.exists(root)).toBe(true);
    await home.dispose();
    expect(await operatorStorage.exists(root)).toBe(false);
  });

  it('passes the task docker image into the loop', async () => {
    const snap = await snapshotPersonality(operatorStorage, operatorDataDir, PERSONALITY);
    const home = await prepareEvalHome(
      operatorStorage,
      join(operatorDataDir, 'evals', 'homes', 'run-docker'),
      `attempt-${Date.now()}`,
      snap,
      join(outerHome, 'fixture'),
      [],
    );
    const runtime = await createEvalLoop(operatorConfig(), home, loadTask());
    try {
      const backend = runtime.executionBackends.get('docker');
      const constructed =
        backend !== undefined && 'constructedWith' in backend
          ? (backend as { constructedWith?: ExecutionBackendConfig }).constructedWith
          : undefined;
      expect(constructed?.images).toEqual({ default: TASK_IMAGE });
      // D10 ceiling: 3 × the task's env.cpu (1) and env.memoryMb (512).
      expect(constructed?.cpu).toBe(3);
      expect(constructed?.memoryMb).toBe(1536);
    } finally {
      await runtime.dispose();
      await home.dispose();
    }
  });

  it('sets disablePostTurnLearning', async () => {
    const spy = vi.spyOn(DefaultHookRegistry.prototype, 'registerVoid');
    const home = await openHome();
    try {
      const runtime = await createEvalLoop(
        { ...operatorConfig(), memoryCapture: { enabled: true } },
        home,
        loadTask(),
        loopOpts,
      );
      try {
        const agentDone = spy.mock.calls.filter(([name]) => name === 'agent_done').length;
        expect(agentDone).toBe(0);
        expect(runtime.onMemoryCaptured).toBeUndefined();
      } finally {
        await runtime.dispose();
      }
    } finally {
      spy.mockRestore();
      await home.dispose();
    }
  });

  it('forces markdown when the operator uses vault and records it on the home', async () => {
    const home = await openHome();
    const logLines: string[] = [];
    const logger: Logger = {
      info: (line: string) => {
        logLines.push(line);
        if (line.startsWith('createEvalLoop: assembly')) assemblyDurations.push(line);
      },
      warn: () => {},
      error: () => {},
      debug: () => {},
      child: () => logger as Logger,
    };
    home.logger = logger;
    const runtime = await createEvalLoop(vaultOperatorConfig(), home, loadTask(), loopOpts);
    try {
      expect(home.memoryFingerprint).toBe('memory:markdown(forced-from-vault)');
      expect(runtime.memoryBundle.backend).toBe('markdown');
      expect(logLines.some((l) => l.startsWith('createEvalLoop: assembly'))).toBe(true);
    } finally {
      await runtime.dispose();
      await home.dispose();
    }
  });
});

describe('evalWiringConfig (D6 agent sandbox)', () => {
  it('forces allowLocalFallback false even when the operator opted in', () => {
    const cfg = evalWiringConfig(
      { ...operatorConfig(), execution: { allowLocalFallback: true, docker: { image: IMAGE } } },
      loadTask(),
    );
    expect(cfg.execution?.allowLocalFallback).toBe(false);
  });

  it('runs the task image with the 3x cpu and memory ceiling, capped', () => {
    const task = loadTask();
    expect(evalWiringConfig(operatorConfig(), task).execution?.docker).toMatchObject({
      image: TASK_IMAGE,
      cpu: 3,
      memoryMb: 1536,
    });
    const big = {
      ...task,
      manifest: { ...task.manifest, env: { ...task.manifest.env, cpu: 8, memoryMb: 4096 } },
    };
    expect(evalWiringConfig(operatorConfig(), big).execution?.docker).toMatchObject({
      cpu: 4,
      memoryMb: 8192,
    });
  });
});
