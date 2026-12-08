// The owner's redo of an undone `git_merge` makes its sha landable again (`undoneMerges`,
// mission-verified-sha.ts), only through `MissionActionLedger.redo` (owner-only); the runtime path
// refuses an agent actor; a refusal reads as a plain sentence (`redoRefusal`, mission-undo.ts).
import { SQLiteGoalStore } from '@ethosagent/goal-store';
import {
  createMissionAuditView,
  createMissionLedgerView,
  MissionActionLedger,
  MissionAudit,
} from '@ethosagent/mission-runner';
import { SQLiteMissionStore } from '@ethosagent/mission-store';
import { describe, expect, it, vi } from 'vitest';
import { questionMethods } from '../compose-missions-questions';
import { redoRefusal } from '../mission-undo';
import { defaultVerificationOf, undoneMerges } from '../mission-verified-sha';

const SHA = 'c'.repeat(40);
const RECIPE = { remote: '/srv/app.git', branch: 'main', from: '0'.repeat(40), to: SHA };

function rig() {
  const store = new SQLiteMissionStore(':memory:');
  store.insertMission({
    id: 'm',
    personalityId: 'engineer',
    title: 'm',
    charterPath: 'missions/m/charter.yaml',
    charterSha256: 'a'.repeat(64),
    level: 2,
    mode: 'yolo',
    traceId: 't',
  });
  const ledger = new MissionActionLedger({
    store: createMissionLedgerView(store),
    audit: new MissionAudit(createMissionAuditView(store)),
    guard: async () => ({ ok: true }),
    undoPorts: { git_merge: async () => ({ ok: true }) },
    redoPorts: {
      git_merge: {
        check: async (recipe) => ({ ok: true, recipe }),
        apply: async () => ({ ok: true }),
      },
    },
  });
  const goals = new SQLiteGoalStore(':memory:');
  const g = goals.create({
    userId: 'u',
    personalityId: 'p',
    origin: 'mission:m',
    title: 't',
    goalText: 'g',
  });
  goals.updateStatus(g.id, 'completed', { verificationLevel: 'verified', verifiedSha: SHA });
  const gate = defaultVerificationOf(goals, () => store.listActions('m'));
  const ask = () => gate({ missionId: 'm', goalId: g.id, sha: SHA });
  return { store, ledger, ask, goalId: g.id };
}

async function mergedThenUndone(r: ReturnType<typeof rig>) {
  const ran = await r.ledger.run(
    {
      missionId: 'm',
      actor: 'mission:m',
      goalId: r.goalId,
      toolName: 'git_merge',
      class: 'git_merge',
      target: 'git:/srv/app.git',
      reversible: true,
      undoRecipe: RECIPE,
      idempotencyKey: 'merge-1',
    },
    async () => ({}),
  );
  if (ran.status !== 'ran') throw new Error('expected ran');
  expect((await r.ledger.undo(ran.action.id, 'web:admin')).ok).toBe(true);
  return ran.action.id;
}

describe('landable again after the owner redoes an undone merge', () => {
  it('blocked after the undo, landable after a done redo, blocked again after the redo is undone', async () => {
    const r = rig();
    expect(await r.ask()).toEqual({ level: 'verified', sha: SHA });
    const id = await mergedThenUndone(r);
    expect(await r.ask()).toBeNull();
    const redo = await r.ledger.redo(id, 'web:admin');
    if (!redo.ok) throw new Error(redo.code);
    expect(await r.ask()).toEqual({ level: 'verified', sha: SHA });
    expect((await r.ledger.undo(redo.redo.id, 'cli')).ok).toBe(true);
    expect(await r.ask()).toBeNull();
  });

  it('an agent actor cannot redo, and cannot mint a redo row through record: the sha stays blocked', async () => {
    const r = rig();
    const id = await mergedThenUndone(r);
    expect(await r.ledger.redo(id, 'mission:m')).toEqual({ ok: false, code: 'owner_required' });
    await expect(
      r.ledger.record({
        missionId: 'm',
        actor: 'mission:m',
        toolName: 'redo',
        class: 'git_merge',
        target: 'git:/srv/app.git',
        reversible: true,
        undoRecipe: RECIPE,
      }),
    ).rejects.toThrow(/redo_reserved/);
    expect(await r.ask()).toBeNull();
  });

  it('a done git_merge row the agent recorded for the sha does not lift the block; only a redo row does', () => {
    const recipe = JSON.stringify(RECIPE);
    const undone = {
      actionClass: 'git_merge' as const,
      state: 'undone' as const,
      undoRecipeJson: recipe,
    };
    const agentDone = { ...undone, state: 'done' as const, toolName: 'git_merge' };
    const redoDone = { ...agentDone, toolName: 'redo' };
    expect(undoneMerges([undone, agentDone]).has(SHA)).toBe(true);
    expect(undoneMerges([undone, redoDone]).has(SHA)).toBe(false);
    // Order matters: a redo BEFORE the undo does not lift a later undo.
    expect(undoneMerges([redoDone, undone]).has(SHA)).toBe(true);
  });
});

describe('MissionsRuntime.redoAction', () => {
  it('refuses an agent actor before the ledger is reached', async () => {
    const redo = vi.fn();
    const m = questionMethods({
      guarded: (fn) => fn(),
      disposed: () => false,
      inert: async () => false,
      locked: async (fn) => ({ held: true, value: await fn() }),
      build: () => ({ questions: {}, act: { ledger: { redo } }, view: {}, audit: {} }) as never,
      refusals: {
        disabled: { code: 'missions_disabled', message: 'off' },
        disposed: { code: 'missions_disposed', message: 'gone' },
      },
    });
    expect(await m.redoAction('a1', 'mission:m')).toEqual({ ok: false, code: 'owner_required' });
    expect(redo).not.toHaveBeenCalled();
  });
});

describe('redoRefusal', () => {
  it('words each refusal as a plain sentence with a stable reason', () => {
    expect(redoRefusal('not_fast_forward')).toMatchObject({
      reason: 'not_fast_forward',
      kind: 'conflict',
      message: expect.stringContaining('Main has moved'),
    });
    expect(redoRefusal('owner_required').kind).toBe('forbidden');
    expect(redoRefusal('not_found').kind).toBe('not_found');
    expect(redoRefusal('guard:paused').reason).toBe('guard_refused');
  });
});
