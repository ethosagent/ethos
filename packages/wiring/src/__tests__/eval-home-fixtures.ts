// D5 / D8.2 — an eval attempt owns its home: snapshot, fixture, seed memory,
// sessions.db, and markdown memory. Driven through the real composition root
// (`createEvalLoop` → `createAgentLoop`) with the operator's tree beside it.

import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { LoadedTask } from '@ethosagent/eval-harness';
import { FsStorage } from '@ethosagent/storage-fs';
import type { WiringConfig as LoopConfig } from '../index';

export const PERSONALITY = 'eval-fixture';

export const TASK_IMAGE = `ghcr.io/ethos/eval-node24@sha256:${'a'.repeat(64)}`;

export const IMAGE = `mirror.gcr.io/library/node@sha256:${'c'.repeat(64)}`;

export let outerHome: string;

export let operatorDataDir: string;

export let operatorStorage: FsStorage;

export let server: Server;

export let baseUrl: string;

export const prevEnv: Record<string, string | undefined> = {};

export const assemblyDurations: string[] = [];

export function sessionRowCount(dbPath: string): number {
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

export function sseToolMemoryWrite(): string {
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

export function loadTask(): LoadedTask {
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

export function operatorConfig(): LoopConfig {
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

export function vaultOperatorConfig(): LoopConfig {
  const vaultRoot = join(outerHome, 'vault');
  mkdirSync(vaultRoot, { recursive: true });
  return {
    ...operatorConfig(),
    memory: 'vault',
    memoryVault: { path: vaultRoot },
  };
}

export async function fixtureBeforeAll() {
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
}

export async function fixtureAfterAll() {
  await new Promise<void>((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
  for (const [key, value] of Object.entries(prevEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(outerHome, { recursive: true, force: true });
}
