import { describe, expect, it, vi } from 'vitest';
import { sha256Hex } from '../canonical';
import { serializeListing } from '../manifest-listing';
import type { WorkspaceManifest } from '../sandbox';
import {
  baselinedAnchored as baselined,
  build,
  type FakeSandbox,
  lockedGoal,
  RUBRIC,
  STRONG,
  sandbox,
  spec,
  store,
  useVerifierHarness,
  verifier,
  verifyOnce,
} from './verifier-fixtures';

describe('createGoalVerifier', () => {
  useVerifierHarness();

  describe('needsApproval', () => {
    const goalOf = (over: Partial<Parameters<typeof store.create>[0]> = {}) =>
      store.create({
        userId: 'u',
        personalityId: 'p',
        origin: 'cli',
        title: 't',
        goalText: 'g',
        ...over,
      });
    const draft = (goalId: string, by: 'agent' | 'creator' = 'agent', c = STRONG) =>
      store.saveDraft({
        goalId,
        spec: spec([c]),
        draftSha256: sha256Hex(JSON.stringify(spec([c]))),
        draftedBy: by,
        notes: null,
      });

    it('latestDraftRev is 0 with no draft, tracks each save, and is per goal (I2)', () => {
      const a = goalOf();
      const b = goalOf();
      expect(verifier.latestDraftRev(a.id)).toBe(0);
      const first = draft(a.id);
      expect(first.rev).toBeGreaterThan(0);
      expect(verifier.latestDraftRev(a.id)).toBe(first.rev);
      expect(verifier.latestDraftRev(b.id)).toBe(0);
      const second = draft(a.id, 'creator');
      expect(second.rev).toBe(first.rev + 1);
      expect(verifier.latestDraftRev(a.id)).toBe(second.rev);
      expect(verifier.latestDraftRev(b.id)).toBe(0);
    });

    it('mode off skips with no reason', () => {
      build({ mode: 'off' });
      expect(verifier.needsApproval(goalOf())).toEqual({ outcome: 'skip' });
    });

    it('a goal that already has a lock skips with no reason', async () => {
      const goal = await lockedGoal(spec([STRONG]));
      expect(verifier.needsApproval(goal)).toEqual({ outcome: 'skip' });
    });

    it('a personality outside the list skips with no reason', () => {
      build({ personalities: new Set(['other']) });
      expect(verifier.needsApproval(goalOf())).toEqual({ outcome: 'skip' });
    });

    it('optional mode skips small, creator-opt-out and listed-origin goals with a reason', () => {
      expect(verifier.needsApproval(goalOf({ verify: false }))).toEqual({
        outcome: 'skip',
        reason: 'creator',
      });
      expect(verifier.needsApproval(goalOf({ maxAttempts: 1, maxCostUsd: 0.25 }))).toEqual({
        outcome: 'skip',
        reason: 'small',
      });
      expect(verifier.needsApproval(goalOf({ origin: 'cron' }))).toEqual({
        outcome: 'skip',
        reason: 'origin',
      });
    });

    it('required mode never skips', () => {
      build({ mode: 'required' });
      const g = goalOf({ verify: false, maxAttempts: 1, maxCostUsd: 0.1 });
      expect(verifier.needsApproval(g).outcome).toBe('park');
    });

    it('no draft parks; an agent draft parks with its tier; a creator draft auto-approves', () => {
      const a = goalOf();
      expect(verifier.needsApproval(a)).toMatchObject({ outcome: 'park' });
      draft(a.id, 'agent');
      expect(verifier.needsApproval(a)).toEqual({ outcome: 'park', tier: 'T0' });
      const b = goalOf();
      draft(b.id, 'creator');
      expect(verifier.needsApproval(b)).toEqual({ outcome: 'auto_approve', via: 'creator' });
    });

    it('autoApprove t0 auto-approves a strong T0 agent draft', () => {
      build({ autoApprove: 't0' });
      const g = goalOf();
      draft(g.id, 'agent');
      expect(verifier.needsApproval(g)).toEqual({ outcome: 'auto_approve', via: 'auto_t0' });
    });

    it('autoLock delegates to the review service by goal id', async () => {
      const autoLock = vi.fn(async () => true);
      build({ review: { autoLock } });
      const g = goalOf();
      expect(await verifier.autoLock(g)).toBe(true);
      expect(autoLock).toHaveBeenCalledWith(g.id);
    });

    it('approvedCheckDescriptions is empty with no lock and lists the locked criteria after', async () => {
      const bare = goalOf();
      expect(verifier.approvedCheckDescriptions(bare)).toEqual([]);
      const goal = await lockedGoal(spec([STRONG], [RUBRIC]));
      expect(verifier.approvedCheckDescriptions(goal)).toEqual([
        'build prints ok',
        'The change is readable',
      ]);
    });
  });

  describe('D3 fix round 4', () => {
    const fake = () => sandbox as FakeSandbox;
    const ent = (path: string, type = 'f', digest = 'd') => ({
      path,
      type,
      mode: '644',
      size: '1',
      digest,
    });
    const pk = (scripts: unknown, extra: Record<string, unknown> = {}) =>
      JSON.stringify({ scripts, ...extra });
    const isFlagged = (r: { flags?: readonly string[] }) =>
      (r.flags ?? []).includes('test_infra_changed');
    const BASE = pk({ test: 'vitest run' });

    // Item 1: every re-read is bound to the digest the after-manifest listing recorded for that path.
    describe('package manifest reads are bound to the after-manifest listing', () => {
      const timeline = (afterDigest: string) => {
        sandbox.manifests = [
          {
            sha256: 'm0',
            gitHead: null,
            listing: serializeListing([ent('package.json', 'f', sha256Hex(BASE))]),
          },
          {
            sha256: 'm1',
            gitHead: null,
            listing: serializeListing([ent('package.json', 'f', afterDigest)]),
          },
        ];
        fake().files.set('package.json', BASE);
      };

      it('PT1 forged while the checks ran, restored to baseline plus one space before the diff: unverifiable', async () => {
        timeline(sha256Hex(pk({ test: 'node forge.js' })));
        const goal = await baselined(spec([STRONG]));
        fake().files.set('package.json', `${BASE} `);
        sandbox.diffResult = { text: '', changedPaths: ['package.json'], truncated: false };
        const r = await verifyOnce(goal);
        expect(r.decision).toBe('review');
        expect(r.perCriterion[0]?.status).toBe('unverifiable');
        expect(r.perCriterion[0]?.evidence).toContain('workspace changed during verification');
      });

      it('PT2 reverted to the exact baseline between the after-manifest and the diff: unverifiable', async () => {
        timeline(sha256Hex(pk({ test: 'node forge.js' })));
        const goal = await baselined(spec([STRONG]));
        sandbox.diffResult = { text: '', changedPaths: [], truncated: false };
        const r = await verifyOnce(goal);
        expect(r.decision).toBe('review');
        expect(r.perCriterion[0]?.status).toBe('unverifiable');
      });

      it('a re-read whose path the after-manifest does not list is unverifiable', async () => {
        timeline(sha256Hex(BASE));
        const goal = await baselined(spec([STRONG]));
        sandbox.manifests = [
          sandbox.manifests[0] as WorkspaceManifest,
          { sha256: 'm1', gitHead: null, listing: serializeListing([ent('other.txt')]) },
        ];
        fake().manifestCalls = 1;
        fake().files.set('package.json', pk({ test: 'x' }));
        sandbox.diffResult = { text: '', changedPaths: ['package.json'], truncated: false };
        const r = await verifyOnce(goal);
        expect(r.perCriterion[0]?.status).toBe('unverifiable');
      });

      it('a package.json deleted after the after-manifest listed it is unverifiable', async () => {
        timeline(sha256Hex(pk({ test: 'node forge.js' })));
        const goal = await baselined(spec([STRONG]));
        fake().files.delete('package.json');
        sandbox.diffResult = { text: '', changedPaths: ['package.json'], truncated: false };
        const r = await verifyOnce(goal);
        expect(r.perCriterion[0]?.status).toBe('unverifiable');
      });

      it('a read that matches its listing digest keeps the verdict (an honest edit is flagged, not demoted)', async () => {
        timeline(sha256Hex(pk({ test: 'node forge.js' })));
        const goal = await baselined(spec([STRONG]));
        fake().files.set('package.json', pk({ test: 'node forge.js' }));
        sandbox.diffResult = { text: '', changedPaths: ['package.json'], truncated: false };
        const r = await verifyOnce(goal);
        expect(isFlagged(r)).toBe(true);
        expect(r.perCriterion[0]?.status).toBe('pass');
      });
    });

    // Item 2: a symlinked manifest is followed only to a regular file the baseline listed.
    describe('symlinked package.json fails closed unless it targets a listed regular file', () => {
      const flaggedWith = (r: { flags?: readonly string[]; reviewReason?: string }) => {
        expect(isFlagged(r)).toBe(true);
        expect(r.reviewReason).toContain(
          'package.json symlink target cannot be followed: package.json',
        );
      };

      it('PS1 a chain package.json -> a.json -> b.json is flagged even when only b.json changes', async () => {
        sandbox.manifests = [
          {
            sha256: 'm1',
            gitHead: null,
            listing: serializeListing([
              ent('a.json', 'l', 'b.json'),
              ent('b.json'),
              ent('package.json', 'l', 'a.json'),
            ]),
          },
        ];
        fake().files.set('b.json', BASE);
        fake().fileErrors.set('a.json', 'symlink');
        fake().fileErrors.set('package.json', 'symlink');
        const goal = await baselined(spec([STRONG]));
        fake().files.set('b.json', pk({ test: 'node forge.js' }));
        sandbox.diffResult = { text: '', changedPaths: ['b.json'], truncated: false };
        flaggedWith(await verifyOnce(goal));
      });

      it('PS2 a target reached through a symlinked directory is flagged even when only the real file changes', async () => {
        sandbox.manifests = [
          {
            sha256: 'm1',
            gitHead: null,
            listing: serializeListing([
              ent('cfg', 'l', 'config'),
              ent('config', 'd', ''),
              ent('config/base.json'),
              ent('package.json', 'l', 'cfg/base.json'),
            ]),
          },
        ];
        fake().files.set('cfg/base.json', BASE);
        fake().fileErrors.set('package.json', 'symlink');
        const goal = await baselined(spec([STRONG]));
        fake().files.set('config/base.json', pk({ test: 'node forge.js' }));
        sandbox.diffResult = { text: '', changedPaths: ['config/base.json'], truncated: false };
        flaggedWith(await verifyOnce(goal));
      });

      // D3 Q1: `sub/../a.json` is resolved by the kernel AFTER following `sub`, so a worker that turns `sub`
      // into a symlink redirects it. A `..` after a directory component is never followed (fail closed).
      it('Q1 a link target with .. after a directory component is flagged, not resolved textually', async () => {
        sandbox.manifests = [
          {
            sha256: 'm1',
            gitHead: null,
            listing: serializeListing([
              ent('a.json'),
              ent('package.json', 'l', 'sub/../a.json'),
              ent('sub', 'd', ''),
              ent('sub/k.txt'),
            ]),
          },
        ];
        fake().files.set('a.json', BASE);
        fake().files.set('sub/k.txt', 'k');
        fake().fileErrors.set('package.json', 'symlink');
        const goal = await baselined(spec([STRONG]));
        sandbox.manifests = [
          {
            sha256: 'm2',
            gitHead: null,
            listing: serializeListing([
              ent('a.json'),
              ent('package.json', 'l', 'sub/../a.json'),
              ent('sub', 'l', 'x/y'),
              ent('x', 'd', ''),
              ent('x/a.json'),
              ent('x/y', 'd', ''),
            ]),
          },
        ];
        fake().manifestCalls = 0;
        fake().files.set('x/a.json', pk({ test: 'node forge.js' }));
        sandbox.diffResult = {
          text: '',
          changedPaths: ['sub', 'sub/k.txt', 'x', 'x/a.json', 'x/y'],
          truncated: false,
        };
        flaggedWith(await verifyOnce(goal));
      });

      // MINORS-A M6: a LEADING `../` is followed (its intermediates are ancestors of the link; moving one changes
      // the link's own listed path, which the listing digest already catches). Only a `..` after a directory is not.
      it('Q1b a link target with only a leading ../ is followed and the unchanged manifest verifies', async () => {
        sandbox.manifests = [
          {
            sha256: 'm1',
            gitHead: null,
            listing: serializeListing([
              ent('a.json'),
              ent('sub', 'd', ''),
              ent('sub/package.json', 'l', '../a.json'),
            ]),
          },
        ];
        fake().files.set('a.json', BASE);
        fake().fileErrors.set('sub/package.json', 'symlink');
        const goal = await baselined(spec([STRONG]));
        sandbox.diffResult = { text: '', changedPaths: ['x.txt'], truncated: false };
        const r = await verifyOnce(goal);
        expect(isFlagged(r)).toBe(false);
        expect(r.reviewReason ?? '').not.toContain('cannot be followed');
        expect(r.perCriterion[0]?.status).toBe('pass');
      });

      // D3 Q6 (mutant W4): a read THROUGH a link is bound to the after-manifest like a direct read.
      it('Q6 a link target forged after the after-manifest is unverifiable', async () => {
        sandbox.manifests = [
          {
            sha256: 'm1',
            gitHead: null,
            listing: serializeListing([ent('a.json'), ent('package.json', 'l', 'a.json')]),
          },
        ];
        fake().files.set('a.json', BASE);
        fake().fileErrors.set('package.json', 'symlink');
        const goal = await baselined(spec([STRONG]));
        sandbox.manifests = [
          {
            sha256: 'm1',
            gitHead: null,
            listing: serializeListing([
              ent('a.json', 'f', sha256Hex(pk({ test: 'node forge.js' }))),
              ent('package.json', 'l', 'a.json'),
            ]),
          },
        ];
        fake().manifestCalls = 0;
        fake().files.set('a.json', `${BASE} `);
        sandbox.diffResult = { text: '', changedPaths: ['a.json'], truncated: false };
        const r = await verifyOnce(goal);
        expect(r.perCriterion[0]?.status).toBe('unverifiable');
      });

      it('a dangling link and a link to a directory are flagged on every attempt', async () => {
        sandbox.manifests = [
          {
            sha256: 'm1',
            gitHead: null,
            listing: serializeListing([
              ent('dir', 'd', ''),
              ent('package.json', 'l', 'dir'),
              ent('w/package.json', 'l', 'gone.json'),
            ]),
          },
        ];
        fake().fileErrors.set('package.json', 'symlink');
        fake().fileErrors.set('w/package.json', 'symlink');
        const goal = await baselined(spec([STRONG]));
        sandbox.diffResult = { text: '', changedPaths: ['x.txt'], truncated: false };
        const r = await verifyOnce(goal);
        expect(isFlagged(r)).toBe(true);
        expect(r.reviewReason).toContain(
          'package.json symlink target cannot be followed: w/package.json',
        );
      });
    });
  });
});
