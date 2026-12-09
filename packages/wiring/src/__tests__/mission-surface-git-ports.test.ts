// The live bug: `ethos missions redo <id> <git_push action>` answered `not_redoable` ("Only a git push
// or a git merge can be redone") because the CLI's standalone runtime had no git, so
// `buildActParts` bound no `git_push` / `git_merge` undo or redo port. The CLI now passes `hostGit`
// (`createStandaloneMissions`, the SAME `createMissionHostGit` factory the loop host uses), and these
// cases pin that the composed runtime has those ports, and that the redo reads the goal's verifiedSha
// from goals.db. The port behaviour itself is pinned by tools-missions' git-redo.test.ts.

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MetricsGoalStore } from '@ethosagent/goal-store/metrics';
import { SQLiteMissionStore } from '@ethosagent/mission-store';
import { FsStorage } from '@ethosagent/storage-fs';
import type { PersonalityConfig } from '@ethosagent/types';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createStandaloneMissions, type StandaloneMissions } from '../mission-surface';

let home: string;
let dataDir: string;
let remote: string;
const open: StandaloneMissions[] = [];
const raws: { close(): void }[] = [];

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'ethos-surface-git-'));
  dataDir = join(home, '.ethos');
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(
    join(dataDir, 'constitution.yaml'),
    'missions:\n  enabled: true\n  maxLevel: 4\n  maxUsdPerDay: 20\n',
  );
  remote = join(home, 'app.git');
  git(home, 'init', '--bare', '-q', '-b', 'main', remote);
});
afterEach(async () => {
  for (const r of raws.splice(0)) r.close();
  for (const s of open.splice(0)) await s.dispose();
  rmSync(home, { recursive: true, force: true });
});

const ENGINEER = { id: 'engineer', toolset: ['terminal'] } as unknown as PersonalityConfig;
const endsOn = new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10);
const charter = (): string =>
  [
    'id: m1',
    'title: Mission m1',
    'personality: engineer',
    'outcome: Ship the thing people use',
    'level: 0',
    'mode: standard',
    'versions:',
    '  - id: v0',
    '    done_when: it works',
    `grant: { git: { remote: ${remote} } }`,
    `stop: { ends_on: ${endsOn} }`,
    '',
  ].join('\n');

async function standalone(withGit: boolean): Promise<StandaloneMissions> {
  const s = createStandaloneMissions({
    storage: new FsStorage(),
    dataDir,
    personalities: { get: (id) => (id === 'engineer' ? ENGINEER : undefined) },
    writeLockWaitMs: 50,
    ...(withGit ? { hostGit: { stateDir: dataDir } } : {}),
  });
  open.push(s);
  const saved = await s.missions.save({ yaml: charter(), actor: { id: 'cli' } });
  expect(saved.ok, JSON.stringify(saved)).toBe(true);
  // An undo or redo is refused on a draft (`guard:mission_draft`); the owner activates it first.
  const sha = (await s.missions.open()).view.getMission('m1')?.charterSha256 as string;
  await s.missions.transition('m1', { state: 'active', expectedCharterSha256: sha }, 'cli');
  return s;
}

/** A `done` (and optionally then `undone`) row of `cls` in missions.db, as the ledger writes it. */
function action(cls: 'git_push' | 'git_merge', id: string, undone: boolean, goalId?: string) {
  const store = new SQLiteMissionStore(join(dataDir, 'missions.db'));
  raws.push(store);
  const event = store.appendEvent({
    id: `e-${id}`,
    missionId: 'm1',
    traceId: `t-${id}`,
    kind: 'action',
    actor: 'mission:m1',
    payloadJson: '{}',
    redacted: false,
  });
  const sha = 'a'.repeat(40);
  store.recordActionIntent({
    id,
    missionId: 'm1',
    toolName: cls,
    actionClass: cls,
    target: `git:${remote}`,
    reversible: true,
    eventId: event.id,
    idempotencyKey: `k-${id}`,
    undoRecipeJson: JSON.stringify(
      cls === 'git_push'
        ? { remote, branch: 'feat-x', sha }
        : { remote, branch: 'main', from: null, to: sha },
    ),
    ...(goalId !== undefined ? { goalId } : {}),
  });
  store.settleAction(id, { state: 'done' });
  if (undone) store.markUndone(id, 'undone');
}

describe('createStandaloneMissions hostGit: the git_push / git_merge undo and redo ports', () => {
  it('without hostGit (the old CLI) a push or merge has no undo port and no redo port', async () => {
    const s = await standalone(false);
    action('git_push', 'push-done', false);
    action('git_merge', 'merge-done', false);
    action('git_push', 'push-undone', true);
    action('git_merge', 'merge-undone', true);
    expect(await s.missions.undoAction('push-done', 'cli')).toEqual({
      ok: false,
      code: 'no_undo_port',
    });
    expect(await s.missions.undoAction('merge-done', 'cli')).toEqual({
      ok: false,
      code: 'no_undo_port',
    });
    expect(await s.missions.redoAction('push-undone', 'cli')).toEqual({
      ok: false,
      code: 'not_redoable',
    });
    expect(await s.missions.redoAction('merge-undone', 'cli')).toEqual({
      ok: false,
      code: 'not_redoable',
    });
  });

  it('with hostGit both classes reach their ports: no no_undo_port, no not_redoable', async () => {
    const s = await standalone(true);
    action('git_push', 'push-done', false);
    action('git_merge', 'merge-done', false);
    action('git_push', 'push-undone', true);
    action('git_merge', 'merge-undone', true);
    for (const id of ['push-done', 'merge-done']) {
      const r = await s.missions.undoAction(id, 'cli');
      expect(r).not.toBeNull();
      expect(r).not.toMatchObject({ code: 'no_undo_port' });
    }
    for (const id of ['push-undone', 'merge-undone']) {
      const r = await s.missions.redoAction(id, 'cli');
      expect(r).not.toBeNull();
      expect(r).not.toMatchObject({ code: 'not_redoable' });
    }
  });

  it("the redo's verifiedSha check reads the goal from goals.db", async () => {
    const goals = new MetricsGoalStore(join(dataDir, 'goals.db'));
    raws.push(goals);
    const goal = goals.create({
      userId: 'owner',
      personalityId: 'engineer',
      origin: 'mission:m1',
      title: 'g',
      goalText: 'g',
    });
    const s = await standalone(true);
    action('git_push', 'push-unverified', true, 'g-unknown');
    action('git_push', 'push-verified', true, goal.id);
    const unverified = await s.missions.redoAction('push-unverified', 'cli');
    goals.updateStatus(goal.id, 'completed', { verifiedSha: 'a'.repeat(40) });
    const verified = await s.missions.redoAction('push-verified', 'cli');
    // No goal row: the port refuses `not_verified`. The goal's verifiedSha IS the recorded sha: the
    // check goes past it (the sha was never staged in this test, so it stops there).
    expect(unverified).toEqual({ ok: false, code: 'not_verified' });
    expect(verified).toEqual({ ok: false, code: 'sha_not_staged' });
  });
});
