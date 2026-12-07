import { canonicalJson, sha256Hex } from '@ethosagent/goal-verifier';
import type { ExecutableCheck, ExecutionPosture, VerifierSpec } from '@ethosagent/types';
import { describe, expect, it, vi } from 'vitest';
import { createGoalVerification, workerSandboxed } from '../goal-verification';
import {
  baseConfig,
  blobPath,
  dataDir,
  IMG,
  input,
  LISTING,
  mkGoal,
  PG,
  runnerStub,
  SPEC,
  STRONG,
  storage,
  store,
  useGoalVerificationFixtures,
} from './goal-verification-fixtures';

// createGoalVerification, task D4: one review service, one evidence store, the lock it builds, and the
// surfaces. Shared setup: goal-verification-fixtures.ts.
useGoalVerificationFixtures();

describe('one review service, one evidence store', () => {
  it("the verifier's autoLock is the review service's", async () => {
    const v = await createGoalVerification(input());
    if (!v) throw new Error('composed nothing');
    const spy = vi.spyOn(v.review, 'autoLock').mockResolvedValue(true);
    const g = mkGoal();
    await v.verifier.autoLock(g);
    expect(spy).toHaveBeenCalledWith(g.id);
  });

  it('evidence is stored under goals/evidence through the compose-time storage', async () => {
    const v = await createGoalVerification(input());
    if (!v) throw new Error('composed nothing');
    const g = mkGoal();
    const row = await v.evidence.put({
      goalId: g.id,
      attemptN: 1,
      criterionId: 'c1',
      kind: 'check_stdout',
      producer: 'runner',
      mime: 'text/plain',
      text: 'hello evidence',
    });
    const blob = blobPath(row.contentSha256);
    expect(await storage.exists(blob)).toBe(true);
  });

  it("prune is handed every goal id, so a blob a goal still references survives another goal's prune", async () => {
    const v = await createGoalVerification(input());
    if (!v) throw new Error('composed nothing');
    const a = mkGoal('a');
    const b = mkGoal('b');
    const put = (goalId: string) =>
      v.evidence.put({
        goalId,
        attemptN: 1,
        criterionId: 'c1',
        kind: 'check_stdout',
        producer: 'runner',
        mime: 'text/plain',
        text: 'same bytes',
      });
    const ra = await put(a.id);
    await put(b.id);
    store.updateStatus(a.id, 'completed');
    const r = await v.evidence.prune({ olderThanMs: 0 });
    expect(r).toMatchObject({ purged: 1, keptShared: 1 });
    const blob = blobPath(ra.contentSha256);
    expect(await storage.exists(blob)).toBe(true);
  });

  it('puts take the cross-process lock: a held lock refuses the put', async () => {
    const v = await createGoalVerification(input({ evidenceLockWaitMs: 60 }));
    if (!v) throw new Error('composed nothing');
    const { acquireSentinelLock } = await import('../backup/sentinel-lock');
    const { goalEvidenceLockPath } = await import('../goal-evidence-lock');
    const release = await acquireSentinelLock({
      lockPath: goalEvidenceLockPath(dataDir),
      timeoutMs: 0,
      retryMs: 5,
      unreadableStaleMs: 60_000,
      refusal: () => 'held',
    });
    const g = mkGoal();
    await expect(
      v.evidence.put({
        goalId: g.id,
        attemptN: 1,
        criterionId: null,
        kind: 'check_stdout',
        producer: 'runner',
        mime: 'text/plain',
        text: 'x',
      }),
    ).rejects.toThrow(/goal evidence: .*still held/);
    release();
  });
});

describe('the lock the review service builds', () => {
  it('the built lock carries the real baseline sha and the configured images', async () => {
    const v = await createGoalVerification(
      input({
        config: baseConfig({
          goals: { verifier: { mode: 'optional', image: IMG, images: { postgres: PG } } },
        }),
      }),
    );
    if (!v) throw new Error('composed nothing');
    const g = mkGoal();
    store.saveDraft({
      goalId: g.id,
      spec: SPEC,
      draftSha256: sha256Hex(canonicalJson(SPEC)),
      draftedBy: 'creator',
      notes: null,
    });
    store.updateStatus(g.id, 'awaiting_approval');
    const d = store.latestDraft(g.id);
    if (!d) throw new Error('no draft');
    const lockRow = await v.review.approveDraft({
      goalId: g.id,
      rev: d.rev,
      draftSha256: d.draftSha256,
      actor: 'u',
      via: 'cli',
      operator: true,
      acknowledgeWeak: false,
    });
    expect(lockRow.payload.baseline.manifestSha256).toBe(sha256Hex(LISTING));
    expect(lockRow.payload.baseline.manifestSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(lockRow.payload.baseline.gitHead).toBe('abc123');
    expect(lockRow.payload.sandbox).toEqual({ image: IMG, imagesByDriver: { postgres: PG } });
    // P28: approving records the decision; no run is started by the service.
    expect(runnerStub.rejectAwaitingApproval).not.toHaveBeenCalled();
  });

  // D4 minor: with no image the sandbox is unavailable; approving must refuse with a TYPED review error
  // (web 503 / CLI exit 1 through REVIEW_ERROR_HTTP and goalChecksExitCode), never a plain Error (web 500).
  it('no image: approving refuses with the typed unavailable error', async () => {
    const v = await createGoalVerification(
      input({
        sandbox: undefined,
        config: baseConfig({ goals: { verifier: { mode: 'required' } } }),
      }),
    );
    if (!v) throw new Error('composed nothing');
    const g = mkGoal();
    store.saveDraft({
      goalId: g.id,
      spec: SPEC,
      draftSha256: sha256Hex(canonicalJson(SPEC)),
      draftedBy: 'creator',
      notes: null,
    });
    store.updateStatus(g.id, 'awaiting_approval');
    const d = store.latestDraft(g.id);
    if (!d) throw new Error('no draft');
    await expect(
      v.review.approveDraft({
        goalId: g.id,
        rev: d.rev,
        draftSha256: d.draftSha256,
        actor: 'u',
        via: 'cli',
        operator: true,
        acknowledgeWeak: false,
      }),
    ).rejects.toMatchObject({ name: 'ReviewServiceError', code: 'unavailable' });
  });

  it('a locked file the workspace cannot supply refuses the approval', async () => {
    const v = await createGoalVerification(input());
    if (!v) throw new Error('composed nothing');
    const spec: VerifierSpec = {
      ...SPEC,
      checks: [{ ...STRONG, kind: 'command', lockFiles: ['tests/a.test.ts'] } as ExecutableCheck],
    };
    const g = mkGoal();
    store.saveDraft({
      goalId: g.id,
      spec,
      draftSha256: sha256Hex(canonicalJson(spec)),
      draftedBy: 'creator',
      notes: null,
    });
    store.updateStatus(g.id, 'awaiting_approval');
    const d = store.latestDraft(g.id);
    if (!d) throw new Error('no draft');
    await expect(
      v.review.approveDraft({
        goalId: g.id,
        rev: d.rev,
        draftSha256: d.draftSha256,
        actor: 'u',
        via: 'cli',
        operator: true,
        acknowledgeWeak: false,
      }),
    ).rejects.toMatchObject({ code: 'lock_mismatch' });
  });
});

describe('posture and surfaces', () => {
  it('workerSandboxed is true only for the docker and ssh backends', () => {
    const at = (backend: string) => ({ backend }) as unknown as ExecutionPosture;
    expect(workerSandboxed(at('docker'))).toBe(true);
    expect(workerSandboxed(at('ssh'))).toBe(true);
    for (const b of ['local', 'sandbox', 'none']) expect(workerSandboxed(at(b))).toBe(false);
    expect(workerSandboxed(undefined)).toBe(false);
  });

  it('a mission goal adds sandboxed only through missionSandboxed; no posture counts on its own (G-MSN-VERIFY)', () => {
    const at = (backend: string) => ({ backend }) as unknown as ExecutionPosture;
    for (const b of ['local', 'sandbox', 'none']) {
      expect(workerSandboxed(at(b), false)).toBe(false);
      expect(workerSandboxed(at(b), true)).toBe(true);
    }
    expect(workerSandboxed(at('docker'), false)).toBe(true);
    expect(workerSandboxed(undefined, true)).toBe(true);
    expect(workerSandboxed(undefined, false)).toBe(false);
  });

  it('the execution posture is looked up per verified goal, never at compose', async () => {
    const lookups: string[] = [];
    await createGoalVerification(
      input({
        executionPostureFor: (id) => {
          lookups.push(id);
          return undefined;
        },
      }),
    );
    expect(lookups).toEqual([]);
  });

  it('channelApprovers come from goals.verifier.channelApprovers and default to nobody', async () => {
    const v = await createGoalVerification(
      input({
        config: baseConfig({
          goals: {
            verifier: { mode: 'optional', image: IMG, channelApprovers: { slack: ['U1', 'U2'] } },
          },
        }),
      }),
    );
    expect([...(v?.channelApprovers('slack') ?? [])]).toEqual(['U1', 'U2']);
    expect(v?.channelApprovers('discord').size).toBe(0);
  });

  it('configuredDrivers lists the SQL drivers with an image, dockerAvailable asks the sandbox', async () => {
    const v = await createGoalVerification(
      input({
        config: baseConfig({
          goals: { verifier: { mode: 'optional', image: IMG, images: { postgres: PG } } },
        }),
      }),
    );
    expect([...(v?.configuredDrivers() ?? [])]).toEqual(['postgres']);
    expect(await v?.dockerAvailable()).toBe(true);
    expect(await v?.diskCapNote()).toBeNull(); // an injected sandbox has no quota probe
  });
});
