// Plan 02 D8 — "learning never reads the held-out split" (CLAUDE.md rule 12).
//   D8.1  `freezeNightlyCases` with the eval seam open, over a bank holding
//         held-out tasks: no frozen case's `sourceRef` names a held-out id.
//         Enforcers: `evalTasksForLearning` (packages/wiring/src/eval-learning.ts,
//         loads `split: 'train'`) and `learningTasks` (eval-harness
//         learning-export.ts, `split === 'train'` filter). The `learningTasks`
//         filter on its own is pinned by
//         `extensions/eval-harness/src/__tests__/public-adapter.test.ts`.
//   D8.2  a held-out attempt run through `prepareEvalHome` + `createEvalLoop`
//         leaves the operator's sessions.db row count unchanged. Enforcer:
//         `createEvalLoop` passes `dataDir: home.root` (eval-suite.ts).
// D8.3 (training export) is pinned by `eval-training-export.test.ts`.

import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { type LoadedTask, loadSuite } from '@ethosagent/eval-harness';
import { listCases } from '@ethosagent/learning-inbox';
import { FsStorage, InMemoryStorage } from '@ethosagent/storage-fs';
import type { PersonalityConfig } from '@ethosagent/types';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createEvalLoop, prepareEvalHome, snapshotPersonality } from '../eval-suite';
import { createAgentLoop, type WiringConfig } from '../index';
import { freezeNightlyCases } from '../learning-pipeline';
import { idsInSplit, writeBank } from './eval-bank-fixture';

const PID = 'tutor';

describe('D8.1 held-out tasks never become learning cases', () => {
  it('freezes the train tasks of a mixed bank and none of its held-out tasks', async () => {
    const DATA = '/ethos';
    const storage = new InMemoryStorage();
    await storage.mkdir(join(DATA, 'personalities', PID));
    await storage.write(join(DATA, 'personalities', PID, 'SOUL.md'), '# Core\nI teach.\n');
    const trainIds = idsInSplit(PID, 'lessons', 'mix', 'train', 3);
    const heldIds = idsInSplit(PID, 'lessons', 'mix', 'heldout', 3);
    const suitesRoot = join(DATA, 'evals', 'suites');
    await writeBank(
      storage,
      suitesRoot,
      PID,
      PID,
      'lessons',
      [...trainIds, ...heldIds].map((id) => ({ id, prompt: `explain ${id}`, expected: 'because' })),
    );
    // The bank really holds held-out tasks, so the assertion below is not vacuous.
    const all = await loadSuite({ kind: 'dir', root: suitesRoot, storage }, PID, { split: 'all' });
    expect(all.suites[0]?.tasks.filter((t) => t.split === 'heldout')).toHaveLength(3);

    const configs: Record<string, PersonalityConfig> = {
      [PID]: { id: PID, name: 'Tutor', soulFile: join(DATA, 'personalities', PID, 'SOUL.md') },
    };
    await freezeNightlyCases(
      { storage, dataDir: DATA, personalities: { get: (id) => configs[id] } },
      {
        personalityId: PID,
        config: {
          evalSuite: { suites: [PID], nightly: { enabled: true }, weekly: { enabled: true } },
        },
      },
    );

    const refs = (await listCases(storage, DATA, PID)).map((c) => c.sourceRef);
    for (const id of heldIds) expect(refs).not.toContain(`eval:${id}`);
    expect([...refs].sort()).toEqual(trainIds.map((id) => `eval:${id}`).sort());
  });
});

describe('D8.2 a held-out attempt leaves the operator sessions.db untouched', () => {
  const PERSONALITY = 'heldout-fixture';
  let outer: string;
  let operatorDataDir: string;
  let server: Server;
  let baseUrl: string;
  const prevEnv: Record<string, string | undefined> = {};

  function sessionRowCount(dbPath: string): number {
    if (!existsSync(dbPath)) return 0;
    const db = new DatabaseSync(dbPath);
    try {
      const row = db.prepare('SELECT COUNT(*) AS n FROM sessions').get();
      const n = row !== undefined && row !== null && 'n' in row ? row.n : undefined;
      if (typeof n !== 'number') throw new Error('sessions count is not a number');
      return n;
    } finally {
      db.close();
    }
  }

  function sseText(text: string): string {
    const chunks = [
      { choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] },
      {
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        usage: { prompt_tokens: 5, completion_tokens: 2 },
      },
    ].map((c) => ({ id: 'c', object: 'chat.completion.chunk', created: 0, model: 'gpt-4o', ...c }));
    return `${chunks.map((c) => `data: ${JSON.stringify(c)}\n`).join('\n')}\ndata: [DONE]\n\n`;
  }

  function config(): WiringConfig {
    return {
      provider: 'openai-compat',
      model: 'gpt-4o',
      baseUrl: `${baseUrl}/v1`,
      apiKey: 'sk-eval',
      personality: PERSONALITY,
      memory: 'markdown',
      execution: { docker: { image: `mirror.gcr.io/library/node@sha256:${'c'.repeat(64)}` } },
      secretsResolver: {
        get: async () => null,
        set: async () => {},
        delete: async () => {},
        list: async () => [],
      },
    };
  }

  function heldOutTask(): LoadedTask {
    const [id] = idsInSplit(PERSONALITY, 'lessons', 'held', 'heldout', 1);
    if (id === undefined) throw new Error('no held-out id');
    return {
      manifest: {
        schemaVersion: 1,
        id,
        personality: PERSONALITY,
        category: 'lessons',
        difficulty: 'easy',
        input: { prompt: 'a held-out prompt' },
        env: {
          image: `ghcr.io/ethos/eval@sha256:${'a'.repeat(64)}`,
          network: 'none',
          memoryMb: 512,
          cpu: 1,
          timeoutSec: 60,
        },
        checker: { kind: 'answer', run: '{"match":"contains","expected":"ok"}' },
        budget: { maxCostUsd: 0.1, maxToolCalls: 2 },
        source: { kind: 'authored' },
      },
      dir: join(outer, 'task'),
      split: 'heldout',
      hasChecker: false,
      hasSolution: false,
      taskYaml: '',
    };
  }

  beforeAll(async () => {
    outer = mkdtempSync(join(tmpdir(), 'ethos-heldout-'));
    operatorDataDir = join(outer, 'operator', '.ethos');
    const pdir = join(operatorDataDir, 'personalities', PERSONALITY);
    mkdirSync(pdir, { recursive: true });
    writeFileSync(join(pdir, 'SOUL.md'), 'Held-out fixture soul.\n');
    writeFileSync(join(pdir, 'toolset.yaml'), '- memory_write\n');
    writeFileSync(join(pdir, 'config.yaml'), 'name: HeldoutFixture\n');
    mkdirSync(join(outer, 'fixture'), { recursive: true });
    for (const key of ['HOME', 'ETHOS_STATE_DIR'] as const) prevEnv[key] = process.env[key];
    process.env.HOME = join(outer, 'operator');
    process.env.ETHOS_STATE_DIR = operatorDataDir;
    await new Promise<void>((resolve) => {
      server = createServer((req, res) => {
        if (req.method === 'POST' && req.url?.endsWith('/chat/completions')) {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          res.end(sseText('ok'));
          return;
        }
        res.writeHead(404);
        res.end();
      });
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = server.address();
    if (addr === null || typeof addr === 'string') throw new Error('stub listen failed');
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
    for (const [key, value] of Object.entries(prevEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(outer, { recursive: true, force: true });
  });

  it('writes the attempt session into the eval home only', async () => {
    const storage = new FsStorage();
    const operatorDb = join(operatorDataDir, 'sessions.db');
    const operator = await createAgentLoop(config(), {
      dataDir: operatorDataDir,
      workingDir: join(outer, 'operator'),
      disableDocker: true,
      profile: 'cli',
    });
    try {
      for await (const _ of operator.loop.run('prime the operator store', {
        sessionKey: 'cli:operator-prime',
        personalityId: PERSONALITY,
        roomAudience: 'private',
      })) {
        // drain
      }
    } finally {
      await operator.dispose();
    }
    const before = sessionRowCount(operatorDb);
    expect(before).toBeGreaterThan(0);

    const task = heldOutTask();
    const snap = await snapshotPersonality(storage, operatorDataDir, PERSONALITY);
    const home = await prepareEvalHome(
      storage,
      join(operatorDataDir, 'evals', 'homes', 'run-heldout'),
      'attempt-heldout-0',
      snap,
      join(outer, 'fixture'),
      [],
    );
    const runtime = await createEvalLoop(config(), home, task, { disableDocker: true });
    try {
      let done = false;
      for await (const ev of runtime.loop.run(task.manifest.input.prompt, {
        sessionKey: `eval:${task.manifest.id}:0`,
        personalityId: PERSONALITY,
        roomAudience: 'private',
      })) {
        if (ev.type === 'done') done = true;
      }
      expect(done).toBe(true);
      expect(sessionRowCount(join(home.root, 'sessions.db'))).toBeGreaterThan(0);
      expect(sessionRowCount(operatorDb)).toBe(before);
    } finally {
      await runtime.dispose();
      await home.dispose();
    }
  });
});
