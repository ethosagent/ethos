import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SQLiteSessionStore } from '@ethosagent/session-sqlite';
import { FsStorage } from '@ethosagent/storage-fs';
import type { Goal } from '@ethosagent/types';
import { ReviewServiceError } from '@ethosagent/wiring';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createWebApi, WebTokenRepository } from '../../index';
import {
  composedStatus,
  InMemoryGoalStore,
  recordingExecutor,
} from '../../services/__tests__/in-memory-goals';
import type { EvidenceReader } from '../../services/goal-review.service';
import type { GoalsBackend } from '../../services/goals.service';
import {
  makeStubAgentLoop,
  makeStubMemoryBundle,
  makeStubPersonalityRegistry,
} from '../test-helpers';

// F05 over the wire: `createWebApi` hands its caller's goal pair to
// GoalsService, and a refusal when nothing can execute a goal reaches the
// client as `NOT_CONFIGURED` with 503 (middleware/error-envelope.ts
// STATUS_BY_CODE) — a precondition of this server, not a crash.

describe('goals RPC', () => {
  let dataDir: string;
  let sessions: SQLiteSessionStore;

  beforeEach(async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'ethos-goals-rpc-'));
    sessions = new SQLiteSessionStore(':memory:');
  });

  afterEach(async () => {
    sessions.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  async function boot(goals?: GoalsBackend) {
    const { app } = createWebApi({
      dataDir,
      sessionStore: sessions,
      memoryBundle: makeStubMemoryBundle(),
      agentLoop: makeStubAgentLoop(),
      personalities: makeStubPersonalityRegistry(),
      chatDefaults: { model: 'claude-test', provider: 'anthropic' },
      ...(goals ? { goals } : {}),
    });
    const token = await new WebTokenRepository({ dataDir, storage: new FsStorage() }).getOrCreate();
    const exchange = await app.request(`/auth/exchange?t=${token}`, {
      headers: { origin: 'http://localhost:3000', host: 'localhost:3000' },
    });
    const cookie = (exchange.headers.get('set-cookie') ?? '').split(/;\s*/)[0] ?? '';
    return (method: string, input: unknown) =>
      app.request(`/rpc/goals/${method}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie,
          origin: 'http://localhost:3000',
          host: 'localhost:3000',
        },
        body: JSON.stringify({ json: input }),
      });
  }

  it('create is refused with 503 NOT_CONFIGURED when no goal backend is wired', async () => {
    const call = await boot();
    const res = await call('create', { personalityId: 'p', goalText: 'Review this repo' });
    expect(res.status).toBe(503);
    const body = (await res.json()) as { json: { code: string; message: string } };
    expect(body.json.code).toBe('NOT_CONFIGURED');
    expect(body.json.message).toContain('Goal execution is not available');
  });

  it('create runs on the pair createWebApi was given', async () => {
    const store = new InMemoryGoalStore();
    const executor = recordingExecutor({ canExecute: true });
    const call = await boot({ store, executor });

    const res = await call('create', { personalityId: 'p', goalText: 'Review this repo' });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { json: { goal: { id: string } } };
    expect(executor.started).toEqual([body.json.goal.id]);
    expect(store.get(body.json.goal.id)).not.toBeNull();
  });

  const commandCheck = {
    personalityId: 'p',
    goalText: 'Make the tests pass',
    acceptanceCriteria: { checks: [{ description: 'tests pass', command: 'pnpm test' }] },
  };

  it('a check command is refused with 403 FORBIDDEN while goals.allowCheckCommands is off', async () => {
    const store = new InMemoryGoalStore();
    const call = await boot({ store, executor: recordingExecutor({ canExecute: true }) });

    const settings = (await (await call('settings', undefined)).json()) as {
      json: { allowCheckCommands: boolean };
    };
    expect(settings.json.allowCheckCommands).toBe(false);

    const res = await call('create', commandCheck);
    expect(res.status).toBe(403);
    const body = (await res.json()) as { json: { code: string; message: string } };
    expect(body.json.code).toBe('FORBIDDEN');
    expect(body.json.message).toContain('Check commands are disabled');
    expect(store.list()).toEqual([]);
  });

  it('the contract carries a check command through to the goal when the key is on', async () => {
    await writeFile(
      join(dataDir, 'config.yaml'),
      'provider: anthropic\nmodel: claude-test\ngoals.allowCheckCommands: true\n',
    );
    const store = new InMemoryGoalStore();
    const call = await boot({ store, executor: recordingExecutor({ canExecute: true }) });

    const settings = (await (await call('settings', undefined)).json()) as {
      json: { allowCheckCommands: boolean };
    };
    expect(settings.json.allowCheckCommands).toBe(true);

    const res = await call('create', commandCheck);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { json: { goal: { id: string } } };
    expect(store.get(body.json.goal.id)?.acceptanceCriteria?.checks).toEqual([
      { id: 'check-0', description: 'tests pass', command: 'pnpm test' },
    ]);
  });

  it('ask returns the service result over the wire', async () => {
    const store = new InMemoryGoalStore();
    const executor = recordingExecutor({ canExecute: true });
    const call = await boot({ store, executor });
    const created = await call('create', { personalityId: 'p', goalText: 'Review this repo' });
    const { goal } = ((await created.json()) as { json: { goal: { id: string } } }).json;

    const res = await call('ask', { id: goal.id, question: 'where is it?' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ json: { ok: true, qid: 'q_test' } });

    executor.ask = () => ({ ok: false, reason: 'question-pending', qid: 'q_test' });
    const again = await call('ask', { id: goal.id, question: 'and now?' });
    expect(await again.json()).toEqual({
      json: { ok: false, reason: 'question-pending', qid: 'q_test' },
    });

    expect((await call('ask', { id: goal.id, question: '' })).status).toBe(400);
  });

  // `rpc/goals.ts` is the one place a review refusal becomes an ORPCError: the code, the status and
  // the machine-readable reason all reach the client.
  describe('checks.* refusals over the wire', () => {
    // The review face is built from the backend's own review fields (wire-goals.ts `reviewFace`), so the
    // refusal comes from a stub `review` on a backend that also carries the draft and docker fields.
    const backendRefusing = (refusal: ReviewServiceError): GoalsBackend => ({
      store: new InMemoryGoalStore(),
      executor: recordingExecutor({ canExecute: true }),
      verification: {
        latestDraft: () => null,
        getLock: () => null,
        listEvidence: () => [],
        saveDraft: () => {
          throw new Error('unused');
        },
      },
      review: {
        approveDraft: async () => {
          throw refusal;
        },
        rejectDraft: async () => {
          throw refusal;
        },
        decideReview: async () => {
          throw refusal;
        },
        markReviewStarted: () => {},
        reopen: async () => {
          throw refusal;
        },
      },
      dockerAvailable: async () => true,
      composed: { ...composedStatus, configuredDrivers: () => new Set() },
    });
    const sha = 'a'.repeat(64);

    it.each([
      ['weak_spec', 422, 'UNPROCESSABLE_CONTENT'],
      ['forbidden', 403, 'FORBIDDEN'],
      ['conflict', 409, 'CONFLICT'],
    ] as const)('approve %s is %i %s with its reason', async (code, status, orpc) => {
      const call = await boot(backendRefusing(new ReviewServiceError(code, `refused ${code}`)));
      const res = await call('checks/approve', { id: 'g1', rev: 1, draftSha256: sha });
      expect(res.status).toBe(status);
      const body = (await res.json()) as {
        json: { code: string; message: string; data: { reason: string | null } };
      };
      expect(body.json.code).toBe(orpc);
      expect(body.json.message).toBe(`refused ${code}`);
      expect(body.json.data.reason).toBe(code);
    });

    it('a goal that does not exist is 404 NOT_FOUND', async () => {
      const call = await boot(backendRefusing(new ReviewServiceError('conflict', 'x')));
      const res = await call('checks/get', { id: 'nope' });
      expect(res.status).toBe(404);
      const body = (await res.json()) as { json: { code: string } };
      expect(body.json.code).toBe('NOT_FOUND');
    });

    it('decide on a goal that is not in review is 409 CONFLICT with its reason', async () => {
      const call = await boot(
        backendRefusing(
          new ReviewServiceError('bad_state', 'goal g1 is running, not needs_review'),
        ),
      );
      const res = await call('review/decide', { id: 'g1', kind: 'accept', note: '' });
      expect(res.status).toBe(409);
      const body = (await res.json()) as {
        json: { code: string; data: { reason: string | null } };
      };
      expect(body.json.code).toBe('CONFLICT');
      expect(body.json.data.reason).toBe('bad_state');
    });

    it('review.get and review.decide are 503 NOT_CONFIGURED without a review service', async () => {
      const call = await boot();
      expect((await call('review/get', { id: 'g1' })).status).toBe(503);
      expect((await call('review/decide', { id: 'g1', kind: 'retry', note: 'x' })).status).toBe(
        503,
      );
    });

    it('is 503 NOT_CONFIGURED when the host composed no review service', async () => {
      const call = await boot();
      const res = await call('checks/get', { id: 'g1' });
      expect(res.status).toBe(503);
      const body = (await res.json()) as { json: { code: string } };
      expect(body.json.code).toBe('NOT_CONFIGURED');
    });
  });

  // `rpc/goals.ts` hands the wire input to the review service unchanged and maps its refusals.
  describe('evidence.* and reopen over the wire', () => {
    const evidenceRow = (goalId: string) => ({
      id: 'e1',
      goalId,
      attemptN: 2,
      criterionId: 'c1',
      kind: 'check_stdout' as const,
      producer: 'runner' as const,
      contentSha256: 'a'.repeat(64),
      bytes: 3,
      mime: 'text/plain',
      redacted: false,
      truncated: false,
      createdAt: 1,
      purgedAt: null,
    });
    function backend(over: { read?: EvidenceReader['read'] } = {}) {
      const store = new InMemoryGoalStore();
      const goal = store.create({
        userId: 'u',
        personalityId: 'p',
        origin: 'cli',
        title: 't',
        goalText: 'x',
      });
      store.updateStatus(goal.id, 'completed');
      const listEvidence = vi.fn((goalId: string, _o?: { attemptN?: number }) => [
        evidenceRow(goalId),
      ]);
      const reopen = vi.fn(() => store.get(goal.id) as Goal);
      const read = vi.fn(over.read ?? (async () => ({ text: 'abc' })));
      const goals: GoalsBackend = {
        store,
        executor: recordingExecutor({ canExecute: true }),
        verification: {
          latestDraft: () => null,
          getLock: () => null,
          listEvidence,
          saveDraft: () => {
            throw new Error('unused');
          },
        },
        review: {
          approveDraft: vi.fn(),
          rejectDraft: vi.fn(),
          decideReview: vi.fn(),
          markReviewStarted: vi.fn(),
          reopen,
        },
        dockerAvailable: async () => true,
        composed: { ...composedStatus, configuredDrivers: () => new Set(), evidence: { read } },
      };
      return { goals, goalId: goal.id, listEvidence, reopen, read };
    }

    it('evidence/list passes the goal id and the attempt filter through', async () => {
      const b = backend();
      const call = await boot(b.goals);
      const res = await call('evidence/list', { id: b.goalId, attemptN: 2 });
      expect(res.status).toBe(200);
      expect(b.listEvidence).toHaveBeenCalledWith(b.goalId, { attemptN: 2 });
      const body = (await res.json()) as { json: { rows: Array<{ id: string }> } };
      expect(body.json.rows.map((r) => r.id)).toEqual(['e1']);
    });

    it('evidence/get reads the row the client named, as the operator', async () => {
      const b = backend();
      const call = await boot(b.goals);
      const res = await call('evidence/get', { id: b.goalId, evidenceId: 'e1' });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        json: { mime: 'text/plain', text: 'abc', redacted: false, truncated: false },
      });
      expect(b.read).toHaveBeenCalledWith(expect.objectContaining({ id: 'e1' }), {
        operator: true,
      });
    });

    it('a purged blob is 410 GONE over the wire', async () => {
      const b = backend({ read: async () => ({ refused: 'purged' }) });
      const call = await boot(b.goals);
      const res = await call('evidence/get', { id: b.goalId, evidenceId: 'e1' });
      expect(res.status).toBe(410);
      expect(((await res.json()) as { json: { code: string } }).json.code).toBe('GONE');
    });

    it('evidence/prune forwards the age and dryRun to the one pruner, and answers its counts', async () => {
      const counts = { goals: 2, purged: 3, keptShared: 1, blobsRemoved: 2, bytesFreed: 9 };
      const prune = vi.fn(async (_i: { olderThanMs: number; dryRun: boolean }) => counts);
      const b = backend();
      const call = await boot({
        ...b.goals,
        composed: {
          ...composedStatus,
          configuredDrivers: () => new Set(),
          evidence: { read: b.read, prune },
        },
      });
      for (const dryRun of [false, true]) {
        const res = await call('evidence/prune', { olderThanDays: 30, dryRun });
        expect(res.status).toBe(200);
        expect(prune).toHaveBeenLastCalledWith({ olderThanMs: 30 * 86_400_000, dryRun });
        expect(await res.json()).toEqual({ json: { dryRun, olderThanDays: 30, ...counts } });
      }
    });

    it('reopen forwards the goal and the reason as the web actor', async () => {
      const b = backend();
      const call = await boot(b.goals);
      const res = await call('reopen', { id: b.goalId, reason: 'tests were not run' });
      expect(res.status).toBe(200);
      expect(b.reopen).toHaveBeenCalledWith({
        goalId: b.goalId,
        reason: 'tests were not run',
        actor: 'web',
        via: 'web',
      });
    });

    it('reopen of an already reopened goal is 409 CONFLICT with its reason', async () => {
      const b = backend();
      const goals: GoalsBackend = {
        ...b.goals,
        review: {
          ...(b.goals.review as NonNullable<GoalsBackend['review']>),
          reopen: () => {
            throw new ReviewServiceError('bad_state', 'goal was already reopened');
          },
        },
      };
      const call = await boot(goals);
      const res = await call('reopen', { id: b.goalId, reason: 'again' });
      expect(res.status).toBe(409);
      expect(
        ((await res.json()) as { json: { data: { reason: string | null } } }).json.data.reason,
      ).toBe('bad_state');
    });
  });

  describe('metrics over the wire', () => {
    const wire = {
      window: { since: '2026-03-01T00:00:00.000Z', until: '2026-03-31T00:00:00.000Z' },
      completed: 2,
      completedByLevel: {
        verified: 1,
        verified_host: 0,
        human: 0,
        unverified: 0,
        legacy: 0,
        pre_verifier: 1,
      },
      falseDone: 0,
      falseDoneRate: 0,
      falseDoneRateByLevel: { verified: 0 },
      goalsWithExecutableCheck: 1,
      eligibleGoals: 2,
      executableCheckShare: 0.5,
      reviewMinutes: { count: 0, p50: null, p90: null },
      approvalMinutes: { count: 1, p50: 4, p90: 4 },
      contestedRate: 0,
      weakSpecShare: 0,
      testInfraFlagRate: 0,
      lockViolations: 0,
      verifySpendUsd: 0.5,
    };

    it('asks the backend for sinceDays (default 30) ending now and returns its answer', async () => {
      const metrics = vi.fn(async () => wire);
      const call = await boot({
        store: new InMemoryGoalStore(),
        executor: recordingExecutor({ canExecute: true }),
        metrics,
      });
      const before = Date.now();
      const res = await call('metrics', { sinceDays: 7 });
      expect(res.status).toBe(200);
      expect(((await res.json()) as { json: unknown }).json).toEqual(wire);
      const arg = metrics.mock.calls[0] as unknown as [{ since: number; until: number }];
      expect(arg[0].until).toBeGreaterThanOrEqual(before);
      expect(arg[0].until - arg[0].since).toBe(7 * 86_400_000);
      await call('metrics', {});
      const dflt = metrics.mock.calls[1] as unknown as [{ since: number; until: number }];
      expect(dflt[0].until - dflt[0].since).toBe(30 * 86_400_000);
    });

    it('is 503 NOT_CONFIGURED when the backend composes no metrics', async () => {
      const call = await boot({
        store: new InMemoryGoalStore(),
        executor: recordingExecutor({ canExecute: true }),
      });
      const res = await call('metrics', {});
      expect(res.status).toBe(503);
      expect(((await res.json()) as { json: { code: string } }).json.code).toBe('NOT_CONFIGURED');
    });
  });
});
