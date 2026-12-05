import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { InMemorySessionStore } from '@ethosagent/core';
import { FsStorage } from '@ethosagent/storage-fs';
import { EvalSuiteTaskOutputSchema, EvalSuiteTasksOutputSchema } from '@ethosagent/web-contracts';
import { evalsDbPath, SQLiteEvalStore } from '@ethosagent/wiring';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createWebApi, WebTokenRepository } from '../../index';
import { EvalSuiteService } from '../../services/eval-suite.service';
import { seedRun } from '../fixtures/eval-store-seed';
import {
  BANK_SUITE,
  type Bank,
  HELDOUT_CHECKER,
  HELDOUT_PROMPT,
  TRAIN_PROMPT,
  writeTaskBank,
} from '../fixtures/eval-task-bank';
import {
  makeStubAgentLoop,
  makeStubMemoryBundle,
  makeStubPersonalityRegistry,
} from '../test-helpers';

// `evalSuite.tasks` and `evalSuite.task` over HTTP and over the service: the redaction guarantee
// (a held-out task's prompt, checker and fixture names never appear in a response), NOT_FOUND, and
// outcomes read from a seeded evals.db.

describe('evalSuite task browser', () => {
  let dataDir: string;
  let bank: Bank;
  let cookie: string;

  async function boot() {
    const app = createWebApi({
      dataDir,
      sessionStore: new InMemorySessionStore(),
      memoryBundle: makeStubMemoryBundle(),
      agentLoop: makeStubAgentLoop(),
      personalities: makeStubPersonalityRegistry(),
      chatDefaults: { model: 'claude-test', provider: 'anthropic' },
    }).app;
    const token = await new WebTokenRepository({ dataDir, storage: new FsStorage() }).getOrCreate();
    const exchange = await app.request(`/auth/exchange?t=${token}`, {
      headers: { origin: 'http://localhost:3000', host: 'localhost:3000' },
    });
    cookie = (exchange.headers.get('set-cookie') ?? '').split(/;\s*/)[0] ?? '';
    return app;
  }

  async function post(app: Awaited<ReturnType<typeof boot>>, route: string, input: unknown) {
    const res = await app.request(`/rpc/evalSuite/${route}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie,
        origin: 'http://localhost:3000',
        host: 'localhost:3000',
      },
      body: JSON.stringify({ json: input }),
    });
    const text = await res.text();
    return { status: res.status, text };
  }

  function bodyOf(text: string): unknown {
    const body: unknown = JSON.parse(text);
    return typeof body === 'object' && body !== null && 'json' in body ? body.json : undefined;
  }

  beforeEach(async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'ethos-eval-tasks-rpc-'));
    bank = await writeTaskBank(dataDir);
  });

  afterEach(async () => {
    await rm(dataDir, { recursive: true, force: true });
  });

  it('tasks: lists the suite with counts; train rows carry a grader kind, held-out rows do not', async () => {
    const app = await boot();
    const res = await post(app, 'tasks', { suiteId: BANK_SUITE });
    expect(res.status).toBe(200);
    const out = EvalSuiteTasksOutputSchema.parse(bodyOf(res.text));
    expect(out.counts).toEqual({ train: 2, heldout: 2 });
    expect(out.tasks).toHaveLength(4);
    for (const t of out.tasks) {
      if (t.split === 'train') expect(t.graderKind).toBe('answer');
      else expect(t).not.toHaveProperty('graderKind');
    }
  });

  it('tasks: split and search filters', async () => {
    const app = await boot();
    const held = EvalSuiteTasksOutputSchema.parse(
      bodyOf((await post(app, 'tasks', { suiteId: BANK_SUITE, split: 'heldout' })).text),
    );
    expect(held.tasks.map((t) => t.split)).toEqual(['heldout', 'heldout']);
    const found = EvalSuiteTasksOutputSchema.parse(
      bodyOf((await post(app, 'tasks', { suiteId: BANK_SUITE, search: 'train-' })).text),
    );
    expect(found.tasks.map((t) => t.taskId).sort()).toEqual([...bank.trainIds].sort());
  });

  it('task: a train task is full', async () => {
    const app = await boot();
    const res = await post(app, 'task', { taskId: bank.trainIds[0] });
    expect(res.status).toBe(200);
    const task = EvalSuiteTaskOutputSchema.parse(bodyOf(res.text));
    if (task.split !== 'train') throw new Error('expected train');
    expect(task.prompt).toBe(TRAIN_PROMPT);
    expect(task.env.digest).toBe(`sha256:${'c'.repeat(12)}`);
    expect(task.grader.kind).toBe('answer');
    expect(task.fixtureFiles).toEqual([`${TRAIN_PROMPT}-fixture.txt`]);
  });

  it('redaction: the held-out prompt, checker and fixture names are absent from every RPC response', async () => {
    const store = new SQLiteEvalStore(evalsDbPath(dataDir));
    try {
      seedRun(store, {
        runId: 'r1',
        trigger: 'nightly',
        startedAt: 1000,
        suiteId: BANK_SUITE,
        outcomes: { [bank.heldoutIds[0] ?? '']: ['fail'] },
      });
    } finally {
      store.close();
    }
    const app = await boot();
    const list = await post(app, 'tasks', { suiteId: BANK_SUITE });
    const detail = await post(app, 'task', { taskId: bank.heldoutIds[0] });
    for (const res of [list, detail]) {
      expect(res.status).toBe(200);
      expect(res.text).not.toContain(HELDOUT_PROMPT);
      expect(res.text).not.toContain(HELDOUT_CHECKER);
      expect(res.text).not.toContain('HELDOUT-PROMPT');
    }
    const stub = EvalSuiteTaskOutputSchema.parse(bodyOf(detail.text));
    expect(stub.split).toBe('heldout');
    expect(stub.outcomes).toEqual([{ runId: 'r1', outcome: 'fail' }]);
    expect(stub).not.toHaveProperty('prompt');
  });

  it('answers NOT_FOUND for an unknown suite and an unknown task', async () => {
    const app = await boot();
    expect((await post(app, 'tasks', { suiteId: 'nope' })).status).toBe(404);
    expect((await post(app, 'task', { taskId: 'nope/x/y' })).status).toBe(404);
  });

  it('a suite id that names a path is refused by the input schema and by the service, with no path in the answer', async () => {
    const app = await boot();
    for (const suiteId of ['../x', 'engineer/../reviewer']) {
      const res = await post(app, 'tasks', { suiteId });
      expect(res.status).toBe(400);
      expect(res.text).not.toContain(dataDir);
      // Past the schema, the service itself answers unknown (wiring: listed suite dirs only).
      const svc = new EvalSuiteService({ dataDir, storage: new FsStorage() });
      expect(await svc.tasks({ suiteId })).toBeNull();
    }
  });

  it('the service answers null for an unknown suite or task, not an empty list', async () => {
    const svc = new EvalSuiteService({ dataDir, storage: new FsStorage() });
    expect(await svc.tasks({ suiteId: 'nope' })).toBeNull();
    expect(await svc.task({ taskId: 'nope/x/y' })).toBeNull();
  });
});
