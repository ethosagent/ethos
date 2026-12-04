// The shared `SandboxLedgerPort` contract suite (plan 07 Task 2.3). Both
// `createMemoryLedger` and `SQLiteSandboxLedger` run it, so the two cannot
// drift. Exported from `@ethosagent/execution-sandbox/testing`; it registers
// vitest cases, so call it at a test file's top level.

import { describe, expect, it } from 'vitest';
import type { NewSandboxRow, SandboxLedgerPort } from './ledger-port';
import { SandboxIntervalOpenError } from './ledger-port';

const base = (key: string, createdAt = 1_000): NewSandboxRow => ({
  workspaceKey: key,
  provider: 'fake',
  template: 'base',
  cpu: 2,
  memoryMb: 4096,
  createdAt,
});

export function ledgerPortSuite(name: string, make: () => SandboxLedgerPort): void {
  describe(`SandboxLedgerPort contract — ${name}`, () => {
    it('deploymentId is created once and stable', () => {
      const l = make();
      const id = l.deploymentId();
      expect(id).toMatch(/^[0-9a-f-]{16,}$/);
      expect(l.deploymentId()).toBe(id);
    });

    it('insertCreating inserts a creating row once', () => {
      const l = make();
      expect(l.insertCreating({ ...base('goal:a'), holder: 'run:1', region: 'eu' })).toBe(true);
      expect(l.insertCreating(base('goal:a'))).toBe(false);
      const row = l.getByKey('goal:a');
      expect(row).toMatchObject({
        workspaceKey: 'goal:a',
        provider: 'fake',
        state: 'creating',
        holder: 'run:1',
        region: 'eu',
        secretEpoch: 0,
        pinned: false,
        providerSandboxId: null,
        retainUntil: null,
      });
      expect(l.getByKey('goal:missing')).toBeNull();
    });

    it('claim: free, own, stale succeed; a live other holder fails', () => {
      const l = make();
      l.insertCreating(base('goal:a'));
      expect(l.claim('goal:a', 'run:A', 30_000, 10_000)).toBe(true);
      expect(l.claim('goal:a', 'run:A', 30_000, 11_000)).toBe(true);
      expect(l.claim('goal:a', 'run:B', 30_000, 20_000)).toBe(false);
      expect(l.claim('goal:a', 'run:B', 30_000, 41_001)).toBe(true);
      expect(l.getByKey('goal:a')?.holder).toBe('run:B');
      expect(l.claim('goal:none', 'run:A', 30_000, 1)).toBe(false);
    });

    it('heartbeat only for the current holder', () => {
      const l = make();
      l.insertCreating(base('goal:a'));
      l.claim('goal:a', 'run:A', 30_000, 10_000);
      expect(l.heartbeat('goal:a', 'run:A', 20_000)).toBe(true);
      expect(l.getByKey('goal:a')?.holderHeartbeatAt).toBe(20_000);
      expect(l.heartbeat('goal:a', 'run:B', 21_000)).toBe(false);
    });

    it('heartbeatMany refreshes every held key at once and names the ones no longer held', () => {
      const l = make();
      l.insertCreating({ ...base('goal:a'), holder: 'run:A', holderHeartbeatAt: 1 });
      l.insertCreating({ ...base('goal:b'), holder: 'run:B', holderHeartbeatAt: 1 });
      const lost = l.heartbeatMany(
        [
          ['goal:a', 'run:A'],
          ['goal:b', 'run:X'],
          ['goal:none', 'run:A'],
        ],
        50,
      );
      expect(lost).toEqual(['goal:b', 'goal:none']);
      expect(l.getByKey('goal:a')?.holderHeartbeatAt).toBe(50);
      expect(l.getByKey('goal:b')?.holderHeartbeatAt).toBe(1);
      expect(l.heartbeatMany([], 60)).toEqual([]);
    });

    it('transition is a CAS on state and holder, and applies the patch', () => {
      const l = make();
      l.insertCreating({ ...base('goal:a'), holder: 'run:A' });
      expect(l.transition('goal:a', 'run:B', ['creating'], 'running')).toBe(false);
      expect(l.transition('goal:a', 'run:A', ['running'], 'hibernating')).toBe(false);
      expect(
        l.transition('goal:a', 'run:A', ['creating'], 'running', { providerSandboxId: 'sbx-1' }),
      ).toBe(true);
      expect(l.getByKey('goal:a')).toMatchObject({ state: 'running', providerSandboxId: 'sbx-1' });
      expect(
        l.transition('goal:a', undefined, ['running'], 'hibernated', {
          snapshotMode: 'filesystem',
          snapshotRef: 'snap-1',
          snapshotExpiresAt: 99,
        }),
      ).toBe(true);
      expect(l.getByKey('goal:a')).toMatchObject({
        state: 'hibernated',
        snapshotMode: 'filesystem',
        snapshotRef: 'snap-1',
        snapshotExpiresAt: 99,
      });
      expect(l.transition('goal:none', undefined, ['running'], 'lost')).toBe(false);
    });

    it('patch updates fields without touching state', () => {
      const l = make();
      l.insertCreating(base('session:x'));
      l.patch('session:x', { lastExecAt: 5, secretEpoch: 1, pinned: true });
      expect(l.getByKey('session:x')).toMatchObject({
        state: 'creating',
        lastExecAt: 5,
        secretEpoch: 1,
        pinned: true,
      });
    });

    it('findByProviderId ignores destroyed rows', () => {
      const l = make();
      l.insertCreating(base('goal:a'));
      l.transition('goal:a', undefined, ['creating'], 'running', { providerSandboxId: 'sbx-1' });
      expect(l.findByProviderId('fake', 'sbx-1')?.workspaceKey).toBe('goal:a');
      expect(l.findByProviderId('other', 'sbx-1')).toBeNull();
      l.transition('goal:a', undefined, ['running'], 'destroyed');
      expect(l.findByProviderId('fake', 'sbx-1')).toBeNull();
    });

    it('intervals open and close, and a second open interval is refused', () => {
      const l = make();
      l.insertCreating(base('goal:a'));
      l.openInterval('goal:a', 100, 'create', 2, 4096);
      expect(() => l.openInterval('goal:a', 150, 'restore', 2, 4096)).toThrow(
        SandboxIntervalOpenError,
      );
      l.closeInterval('goal:a', 200);
      l.closeInterval('goal:a', 300); // no open interval: a no-op
      l.openInterval('goal:a', 400, 'restore', 2, 4096);
      const ivs = l.intervals('goal:a');
      expect(ivs.map((i) => [i.startedAt, i.endedAt, i.cause])).toEqual([
        [100, 200, 'create'],
        [400, null, 'restore'],
      ]);
      expect(ivs[0]).toMatchObject({ vcpu: 2, memoryMb: 4096, workspaceKey: 'goal:a' });
      expect(l.intervals('goal:none')).toEqual([]);
      expect(l.openIntervalStart('goal:a')).toBe(400);
      l.closeInterval('goal:a', 500);
      expect(l.openIntervalStart('goal:a')).toBeNull();
      expect(l.openIntervalStart('goal:none')).toBeNull();
    });

    it('listByState orders by created_at, then insertion order', () => {
      const l = make();
      l.insertCreating(base('k3', 2_000));
      l.insertCreating(base('k1', 1_000));
      l.insertCreating(base('k2', 2_000));
      l.insertCreating(base('k4', 500));
      l.transition('k4', undefined, ['creating'], 'destroyed');
      expect(l.listByState(['creating']).map((r) => r.workspaceKey)).toEqual(['k1', 'k3', 'k2']);
      expect(l.listByState(['creating', 'destroyed']).map((r) => r.workspaceKey)).toEqual([
        'k4',
        'k1',
        'k3',
        'k2',
      ]);
    });

    it('records and returns events in order', () => {
      const l = make();
      l.recordEvent({
        workspaceKey: 'k',
        kind: 'hibernate',
        durationMs: 12,
        ok: true,
        detail: null,
        createdAt: 1,
      });
      l.recordEvent({
        workspaceKey: 'k',
        kind: 'hibernate',
        durationMs: null,
        ok: false,
        detail: 'busy',
        createdAt: 1,
      });
      expect(l.events('k').map((e) => [e.ok, e.detail, e.durationMs])).toEqual([
        [true, null, 12],
        [false, 'busy', null],
      ]);
    });

    it('seed snapshots: lookup honours expiry; expired ones are listed and deletable', () => {
      const l = make();
      l.recordSeedSnapshot({
        provider: 'fake',
        urlHash: 'h',
        commitSha: 'c1',
        snapshotRef: 's1',
        createdAt: 0,
        expiresAt: 100,
      });
      l.recordSeedSnapshot({
        provider: 'fake',
        urlHash: 'h',
        commitSha: 'c2',
        snapshotRef: 's2',
        createdAt: 0,
        expiresAt: null,
      });
      expect(l.seedSnapshot('fake', 'h', 'c1', 50)?.snapshotRef).toBe('s1');
      expect(l.seedSnapshot('fake', 'h', 'c1', 100)).toBeNull();
      expect(l.seedSnapshot('fake', 'h', 'c2', 1e12)?.snapshotRef).toBe('s2');
      expect(l.seedSnapshot('other', 'h', 'c2', 0)).toBeNull();
      expect(l.expiredSeedSnapshots(100).map((r) => r.commitSha)).toEqual(['c1']);
      l.deleteSeedSnapshot('fake', 'h', 'c1');
      expect(l.expiredSeedSnapshots(100)).toEqual([]);
      // Re-recording the same key replaces the row.
      l.recordSeedSnapshot({
        provider: 'fake',
        urlHash: 'h',
        commitSha: 'c2',
        snapshotRef: 's3',
        createdAt: 5,
        expiresAt: null,
      });
      expect(l.seedSnapshot('fake', 'h', 'c2', 0)?.snapshotRef).toBe('s3');
    });

    it('listSeedSnapshots lists every row of a provider, expired or not (doctor counts them)', () => {
      const l = make();
      const seed = (provider: string, commitSha: string, expiresAt: number | null) =>
        l.recordSeedSnapshot({
          provider,
          urlHash: 'h',
          commitSha,
          snapshotRef: `s-${commitSha}`,
          createdAt: 0,
          expiresAt,
        });
      seed('fake', 'c1', 10);
      seed('fake', 'c2', null);
      seed('other', 'c3', null);
      expect(l.listSeedSnapshots('fake').map((r) => r.commitSha)).toEqual(['c1', 'c2']);
      expect(l.listSeedSnapshots()).toHaveLength(3);
    });

    it('dueForDestroy returns live rows past retain_until, oldest first', () => {
      const l = make();
      l.insertCreating(base('a', 1));
      l.insertCreating(base('b', 2));
      l.insertCreating(base('c', 3));
      l.setRetainUntil('a', 100);
      l.setRetainUntil('b', 50);
      l.setRetainUntil('c', 500);
      expect(l.dueForDestroy(100).map((r) => r.workspaceKey)).toEqual(['a', 'b']);
      l.transition('a', undefined, ['creating'], 'destroyed');
      expect(l.dueForDestroy(100).map((r) => r.workspaceKey)).toEqual(['b']);
      l.setRetainUntil('b', null);
      expect(l.dueForDestroy(1e12).map((r) => r.workspaceKey)).toEqual(['c']);
    });

    it('provider-scoped reads return only that provider’s rows', () => {
      const l = make();
      l.insertCreating(base('a', 1));
      l.insertCreating({ ...base('b', 2), provider: 'other' });
      l.setRetainUntil('a', 5);
      l.setRetainUntil('b', 5);
      for (const provider of ['fake', 'other']) {
        l.recordSeedSnapshot({
          provider,
          urlHash: 'h',
          commitSha: 'c',
          snapshotRef: `s-${provider}`,
          createdAt: 0,
          expiresAt: 1,
        });
      }
      expect(l.listByState(['creating']).map((r) => r.workspaceKey)).toEqual(['a', 'b']);
      expect(l.listByState(['creating'], 'other').map((r) => r.workspaceKey)).toEqual(['b']);
      expect(l.listByState(['creating'], 'none')).toEqual([]);
      expect(l.dueForDestroy(10, 'fake').map((r) => r.workspaceKey)).toEqual(['a']);
      expect(l.dueForDestroy(10).map((r) => r.workspaceKey)).toEqual(['a', 'b']);
      expect(l.expiredSeedSnapshots(10, 'other').map((r) => r.snapshotRef)).toEqual(['s-other']);
      expect(l.expiredSeedSnapshots(10)).toHaveLength(2);
    });

    it('providerStats aggregates one provider’s rows, events and seed snapshots', () => {
      const l = make();
      l.insertCreating(base('a', 1));
      l.insertCreating(base('b', 2));
      l.insertCreating({ ...base('c', 3), provider: 'other' });
      l.transition('b', undefined, ['creating'], 'destroyed');
      const ev = (
        key: string,
        kind: string,
        ok: boolean,
        durationMs: number | null,
        detail: string | null = null,
      ) => l.recordEvent({ workspaceKey: key, kind, ok, durationMs, detail, createdAt: 1 });
      ev('a', 'restore', true, 300);
      ev('a', 'restore', true, 100);
      ev('b', 'restore', true, 200);
      ev('a', 'restore', false, 50);
      ev('a', 'restore', true, null);
      ev('a', 'hibernate', false, null, 'busy');
      ev('a', 'hibernate', false, null, 'not_found');
      ev('b', 'hibernate', true, 10);
      ev('a', 'downgrade', true, null);
      ev('c', 'restore', true, 999);
      ev('c', 'downgrade', true, null);
      l.recordSeedSnapshot({
        provider: 'fake',
        urlHash: 'h',
        commitSha: 'c',
        snapshotRef: 's',
        createdAt: 0,
        expiresAt: 1,
      });
      const stats = l.providerStats('fake');
      expect({
        ...stats,
        restoreDurationsMs: [...stats.restoreDurationsMs].sort((x, y) => x - y),
      }).toEqual({
        workspaces: 1,
        restoreDurationsMs: [100, 200, 300],
        pauseRefusals: 1,
        downgrades: 1,
        seedSnapshots: 1,
      });
      expect(l.providerStats('none')).toEqual({
        workspaces: 0,
        restoreDurationsMs: [],
        pauseRefusals: 0,
        downgrades: 0,
        seedSnapshots: 0,
      });
    });

    it('stores one provider probe per (provider, version) and replaces it on re-record', () => {
      const l = make();
      const probe = {
        provider: 'acme/cloud',
        version: '1.0.0',
        ranAt: 10,
        status: 'downgraded' as const,
        findings: [
          { capability: 'stdin' as const, declared: true, effective: false, reason: 'no echo' },
        ],
      };
      expect(l.providerProbe('acme/cloud', '1.0.0')).toBeNull();
      l.recordProviderProbe(probe);
      expect(l.providerProbe('acme/cloud', '1.0.0')).toEqual(probe);
      expect(l.providerProbe('acme/cloud', '1.0.1')).toBeNull();
      l.recordProviderProbe({ ...probe, ranAt: 20, status: 'passed', findings: [] });
      expect(l.providerProbe('acme/cloud', '1.0.0')).toMatchObject({ ranAt: 20, status: 'passed' });
      const failed = {
        ...probe,
        version: '2.0.0',
        status: 'failed' as const,
        findings: [],
        failure: { step: 'create', error: 'boom' },
      };
      l.recordProviderProbe(failed);
      expect(l.providerProbe('acme/cloud', '2.0.0')).toEqual(failed);
    });
  });
}
