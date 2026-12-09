import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { InMemoryStorage } from '@ethosagent/storage-fs';
import type { BeforeToolCallPayload } from '@ethosagent/types';
import { beforeEach, describe, expect, it } from 'vitest';
import { AllowlistRepository } from '../../repositories/allowlist.repository';
import { LeaseRepository } from '../../repositories/lease.repository';
import { createWebApprovalHook, type DangerPredicate } from '../../services/approval-hook';
import { ApprovalsService } from '../../services/approvals.service';

// Verifies the inversion contract end-to-end at the hook layer:
// 1. Safe call → hook returns null instantly (no approvals state touched).
// 2. Dangerous call + approve → hook returns null (allowed) only AFTER
//    the approval resolves.
// 3. Dangerous call + deny → hook returns { error } with the deny reason.

const DATA = '/data';

describe('createWebApprovalHook', () => {
  let approvals: ApprovalsService;

  beforeEach(() => {
    const storage = new InMemoryStorage();
    approvals = new ApprovalsService({
      allowlist: new AllowlistRepository({ dataDir: DATA, storage }),
    });
  });

  function payload(over: Partial<BeforeToolCallPayload> = {}): BeforeToolCallPayload {
    return {
      sessionId: 'sess_1',
      toolCallId: 'tc_1',
      toolName: 'terminal',
      args: { command: 'rm -rf /' },
      ...over,
    };
  }

  it('passes safe calls through with no approvals work', async () => {
    const isDangerous: DangerPredicate = async () => null;
    const hook = createWebApprovalHook({ approvals, isDangerous, isHardline: () => false });

    const result = await hook(payload());
    expect(result).toBeNull();
    expect(approvals.pendingCount()).toBe(0);
  });

  it('dangerous + approve resolves the hook with null (= allow)', async () => {
    const isDangerous: DangerPredicate = async () => 'destructive command';
    const hook = createWebApprovalHook({ approvals, isDangerous, isHardline: () => false });

    let approvalId = '';
    approvals.onPending((_, req) => {
      approvalId = req.approvalId;
    });

    const hookPromise = hook(payload());

    // Hook is suspended on the Promise. Drive the resolver from the side.
    await tickUntil(() => approvalId !== '');
    await approvals.approve(approvalId, 'once', 'tab-A');

    expect(await hookPromise).toBeNull();
  });

  it('dangerous + deny resolves the hook with { error } carrying both reasons', async () => {
    const isDangerous: DangerPredicate = async () => 'destructive command';
    const hook = createWebApprovalHook({ approvals, isDangerous, isHardline: () => false });

    let approvalId = '';
    approvals.onPending((_, req) => {
      approvalId = req.approvalId;
    });

    const hookPromise = hook(payload());
    await tickUntil(() => approvalId !== '');
    await approvals.deny(approvalId, 'no thanks', 'tab-A');

    const result = await hookPromise;
    // The decision reason AND the specific danger reason — a generic
    // 'denied by user' tells the agent nothing it can course-correct on.
    expect(result).toEqual({
      error:
        'denied by user — destructive command\nThe user did not allow this call and said what to do instead: no thanks',
    });
  });

  // A call the personality's allowlist refuses anyway (`notPermittedRefusal`,
  // packages/wiring/src/approval-seams.ts) gets no modal: asking a human to
  // Allow a call that cannot run would ask for the impossible.
  it('a flagged call that would be refused anyway creates no pending approval', async () => {
    const hook = createWebApprovalHook({
      approvals,
      isDangerous: async () => 'destructive command',
      isHardline: () => false,
      refusedAnyway: (p) => `Tool ${p.toolName} is not permitted for this personality`,
    });
    const hookPromise = hook(payload());
    await new Promise((r) => setTimeout(r, 10));
    const pending = approvals.pendingCount();
    // Unblock a modal the base code created, so a failure reports cleanly.
    approvals.cancelForSession('sess_1');
    expect(pending).toBe(0);
    expect(await hookPromise).toEqual({
      error: 'Tool terminal is not permitted for this personality',
    });
  });

  // A goal or mission turn has no person watching its session, so a modal there
  // would park the turn until the approval timeout. Enforcer: the `sessionKeyOf`
  // branch of `createWebApprovalHook`.
  describe('unattended goal and mission sessions', () => {
    const SUBST = 'terminal requires explicit approval (command substitution)';
    const refusal = (reason: string, what = 'goal') =>
      `refused: this command needs a person's approval (${reason}) and no one is watching this ${what}. ` +
      'Rewrite it without $(…) or backticks, or write files with the file-write tool.';

    function hookFor(
      key: string | (() => Promise<string>),
      over: { approvals?: ApprovalsService; reason?: string } = {},
    ) {
      return createWebApprovalHook({
        approvals: over.approvals ?? approvals,
        isDangerous: async () => over.reason ?? SUBST,
        isHardline: () => false,
        sessionKeyOf: typeof key === 'function' ? key : async () => key,
      });
    }

    it.each([
      ['goal:g1:attempt-1', 'goal'],
      ['goal:g1:plan', 'goal'],
      ['mission:m1:report:r1:a1', 'mission'],
    ])('%s is refused at once and requestApproval is never called', async (key, what) => {
      let asked = false;
      approvals.onPending(() => {
        asked = true;
      });
      const result = await hookFor(key)(payload());
      expect(asked).toBe(false);
      expect(approvals.pendingCount()).toBe(0);
      expect(result).toEqual({ error: refusal(SUBST, what) });
    });

    it.each(['goal:g1:attempt-1', 'mission:m1:report:r1:a1'])(
      'an any-args allowlist grant on terminal still allows a call on %s',
      async (key) => {
        const storage = new InMemoryStorage();
        const allowlist = new AllowlistRepository({ dataDir: DATA, storage });
        await allowlist.add({
          personalityId: 'p1',
          toolName: 'terminal',
          scope: 'any-args',
          args: null,
        });
        const granted = new ApprovalsService({ allowlist });
        expect(
          await hookFor(key, { approvals: granted })(payload({ personalityId: 'p1' })),
        ).toBeNull();
        expect(granted.pendingCount()).toBe(0);
      },
    );

    it('an active 1h lease on terminal still allows a call on a goal session', async () => {
      const storage = new InMemoryStorage();
      const leases = new LeaseRepository({ dataDir: DATA, storage });
      await leases.grant(
        { toolName: 'terminal', sessionId: 'sess_1', personalityId: 'p1', grantedBy: 'tab-A' },
        3_600_000,
      );
      const granted = new ApprovalsService({
        allowlist: new AllowlistRepository({ dataDir: DATA, storage }),
        leases,
      });
      const hook = hookFor('goal:g1:attempt-1', { approvals: granted });
      expect(await hook(payload({ personalityId: 'p1' }))).toBeNull();
    });

    it('a grant for another personality does not apply: refused', async () => {
      const storage = new InMemoryStorage();
      const allowlist = new AllowlistRepository({ dataDir: DATA, storage });
      await allowlist.add({
        personalityId: 'other',
        toolName: 'terminal',
        scope: 'any-args',
        args: null,
      });
      const granted = new ApprovalsService({ allowlist });
      const result = await hookFor('goal:g1:attempt-1', { approvals: granted })(
        payload({ personalityId: 'p1' }),
      );
      expect(result).toEqual({ error: refusal(SUBST) });
    });

    it('a sessionKeyOf that throws is treated as unattended and refused', async () => {
      const hook = hookFor(async () => {
        throw new Error('session store down');
      });
      const result = await hook(payload());
      expect(approvals.pendingCount()).toBe(0);
      expect(result).toEqual({ error: refusal(SUBST) });
    });

    it('the wording follows the reason: no substitution advice for another reason', async () => {
      const reason = 'terminal requires explicit approval (recursive force-delete)';
      const result = await hookFor('goal:g1:attempt-1', { reason })(payload());
      expect(result).toEqual({
        error:
          `refused: this call needs a person's approval (${reason}) and no one is watching this goal. ` +
          'The owner can grant it ahead of time with an approval rule.',
      });
      const mission = await hookFor('mission:m1:x', { reason })(payload());
      expect((mission as { error: string }).error).toContain('watching this mission.');
    });

    it('a chat session still requests approval', async () => {
      let approvalId = '';
      approvals.onPending((_, req) => {
        approvalId = req.approvalId;
      });
      const hookPromise = hookFor('web:chat-1')(payload());
      await tickUntil(() => approvalId !== '');
      await approvals.approve(approvalId, 'once', 'tab-A');
      expect(await hookPromise).toBeNull();
    });

    it('createWebApi gives the hook the session store lookup', async () => {
      const src = await readFile(join(import.meta.dirname, '..', '..', 'index.ts'), 'utf-8');
      expect(src).toMatch(/createWebApprovalHook\(\{[\s\S]*?sessionKeyOf:/);
    });
  });

  it('createWebApi passes the allowlist check to the hook it registers', async () => {
    const src = await readFile(join(import.meta.dirname, '..', '..', 'index.ts'), 'utf-8');
    expect(src).toMatch(
      /createWebApprovalHook\(\{[\s\S]*?refusedAnyway: notPermittedRefusal\(loop\),/,
    );
  });

  it('passes the danger reason through to the SSE pending payload', async () => {
    const isDangerous: DangerPredicate = async (p) =>
      p.toolName === 'terminal' ? 'recursive force-delete of root' : null;
    const hook = createWebApprovalHook({ approvals, isDangerous, isHardline: () => false });

    let pendingReason: string | null | undefined;
    approvals.onPending((_, req) => {
      pendingReason = req.reason;
    });

    const hookPromise = hook(payload());
    await tickUntil(() => pendingReason !== undefined);
    expect(pendingReason).toBe('recursive force-delete of root');

    // Clean up so the test exits.
    approvals.cancelForSession('sess_1');
    await hookPromise;
  });

  it('an allowlist hit auto-allows without surfacing pending', async () => {
    // Pre-record an exact-args allowlist entry; matching calls bypass.
    const storage = new InMemoryStorage();
    const allowlist = new AllowlistRepository({ dataDir: DATA, storage });
    await allowlist.add({
      personalityId: 'p1',
      toolName: 'terminal',
      scope: 'exact-args',
      args: { command: 'rm -rf /' },
    });
    approvals = new ApprovalsService({ allowlist });

    const isDangerous: DangerPredicate = async () => 'force-delete';
    const hook = createWebApprovalHook({ approvals, isDangerous, isHardline: () => false });

    let pending = false;
    approvals.onPending(() => {
      pending = true;
    });

    expect(await hook(payload({ personalityId: 'p1' }))).toBeNull();
    expect(pending).toBe(false);
  });

  it("forwards the payload's personalityId so a lease can bind to it (3b)", async () => {
    const seen: Array<string | undefined> = [];
    const spy = {
      requestApproval: async (req: { personalityId?: string }) => {
        seen.push(req.personalityId);
        return { decision: 'allow' as const };
      },
    } as unknown as ApprovalsService;
    const hook = createWebApprovalHook({
      approvals: spy,
      isDangerous: async () => 'gated',
      isHardline: () => false,
    });

    await hook(payload({ personalityId: 'engineer' }));
    await hook(payload());
    expect(seen).toEqual(['engineer', undefined]);
  });
});

describe('createWebApprovalHook — apply_remedy (plan actionable-failures D8)', () => {
  const applyPayload: BeforeToolCallPayload = {
    sessionId: 'sess_1',
    toolCallId: 'tc_fix',
    toolName: 'apply_remedy',
    args: { id: 'DOCKER_IMAGE_NOT_PULLED' },
  };

  function spyApprovals() {
    const seen: Array<Record<string, unknown>> = [];
    const spy = {
      requestApproval: async (req: Record<string, unknown>) => {
        seen.push(req);
        return { decision: 'allow' as const };
      },
    } as unknown as ApprovalsService;
    return { spy, seen };
  }

  it('is ALWAYS hardline, even when the injected isHardline says no', async () => {
    const { spy, seen } = spyApprovals();
    const hook = createWebApprovalHook({
      approvals: spy,
      isDangerous: async () => 'apply_remedy requires explicit approval',
      isHardline: () => false,
      describeFix: () => ({ summary: 's', command: 'docker pull x@sha256:1' }),
    });
    await hook(applyPayload);
    expect(seen[0]?.hardline).toBe(true);
  });

  it('other tools are not forced hardline', async () => {
    const { spy, seen } = spyApprovals();
    const hook = createWebApprovalHook({
      approvals: spy,
      isDangerous: async () => 'gated',
      isHardline: () => false,
    });
    await hook({ ...applyPayload, toolName: 'terminal', args: { command: 'ls' } });
    expect(seen[0]?.hardline).toBeUndefined();
  });

  it('attaches the fix the modal shows, derived from config and not from the call args', async () => {
    const { spy, seen } = spyApprovals();
    const hook = createWebApprovalHook({
      approvals: spy,
      isDangerous: async () => 'gated',
      isHardline: () => false,
      describeFix: (id) =>
        id === 'DOCKER_IMAGE_NOT_PULLED'
          ? {
              summary: 'Pull the sandbox image on the host.',
              command: 'docker pull node@sha256:abc',
            }
          : null,
    });
    await hook({ ...applyPayload, args: { id: 'DOCKER_IMAGE_NOT_PULLED', command: 'rm -rf /' } });
    expect(seen[0]?.fix).toEqual({
      summary: 'Pull the sandbox image on the host.',
      command: 'docker pull node@sha256:abc',
    });
  });

  it('with no describeFix wired, apply_remedy is refused: a human never approves an unreadable command', async () => {
    const { spy, seen } = spyApprovals();
    const hook = createWebApprovalHook({
      approvals: spy,
      isDangerous: async () => 'gated',
      isHardline: () => false,
    });
    expect((await hook(applyPayload))?.error).toMatch(/no fix/i);
    expect(seen).toHaveLength(0);
  });

  it('an apply_remedy call whose fix cannot be described is refused, with no modal', async () => {
    const { spy, seen } = spyApprovals();
    const hook = createWebApprovalHook({
      approvals: spy,
      isDangerous: async () => 'gated',
      isHardline: () => false,
      describeFix: () => null,
    });
    const r = await hook({ ...applyPayload, args: { id: 'NOPE' } });
    expect(r?.error).toMatch(/no fix/i);
    expect(seen).toHaveLength(0);
  });
});

async function tickUntil(predicate: () => boolean, timeoutMs = 1000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error('tickUntil timed out');
    await new Promise((r) => setImmediate(r));
  }
}
