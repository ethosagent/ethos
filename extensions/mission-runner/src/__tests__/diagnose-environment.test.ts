// Plan D2, environment fixes within the grant: the mission cannot apply any of them without widening a grant or
// acting for the owner (`grant.network.allow` is the host-side loopback exemption only, `workspace.network` is
// owner-only to loosen), so the diagnosis detects the case and writes the exact fix, and still blocks.
// Enforcers: `environmentFix` / `failedTarget` (act/diagnose-environment.ts), `writeDiagnosis` (act/diagnose-item.ts).

import type { MissionCharter } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { environmentFix, failedTarget } from '../act/diagnose-environment';
import type { DiagnoseGoalEvent } from '../act/diagnose-evidence';
import { world } from './question-fixtures';
import { V0 } from './version-fixtures';

type Charter = Pick<MissionCharter, 'grant' | 'workspace'>;
const net = (excerpt: string) => ({ rule: 'network', excerpt });
const charter = (over: Partial<Charter> = {}): Charter => ({
  grant: { network: { allow: ['localhost:5432'] } },
  workspace: { provider: 'docker' },
  ...over,
});

describe('failedTarget', () => {
  it('reads the host and port a network error names', () => {
    expect(failedTarget('getaddrinfo ENOTFOUND registry.npmjs.org')).toEqual({
      host: 'registry.npmjs.org',
    });
    expect(failedTarget('connect ECONNREFUSED 127.0.0.1:5432')).toEqual({
      host: '127.0.0.1',
      port: '5432',
    });
    expect(failedTarget('nothing to see')).toBeUndefined();
  });
});

describe('environmentFix', () => {
  it('a closed box: the owner must open workspace.network', () => {
    const fix = environmentFix(
      net('getaddrinfo ENOTFOUND registry.npmjs.org'),
      charter({ workspace: { provider: 'docker', network: 'none' } }),
    );
    expect(fix).toContain('`workspace.network: none`');
    expect(fix).toContain('registry.npmjs.org');
    expect(fix).toContain('Only the owner can loosen it');
  });

  it('a loopback port the grant names but nothing ran: start it, no grant change', () => {
    const fix = environmentFix(net('connect ECONNREFUSED localhost:5432'), charter());
    expect(fix).toBe(
      'nothing was listening on localhost:5432, which the grant names (`localhost:5432` in `grant.network.allow`): start that service on the host, then Retry',
    );
  });

  it("a local deploy's port names its compose file", () => {
    const fix = environmentFix(
      net('connect ECONNREFUSED 127.0.0.1:8080'),
      charter({ grant: { deploy: [{ local: { compose: 'compose.yml', port: 8080 } }] } }),
    );
    expect(fix).toContain("the grant's local deploy `compose.yml` on port 8080");
  });

  it('a loopback port the grant does not name: the owner must add it', () => {
    const fix = environmentFix(net('connect ECONNREFUSED 127.0.0.1:6379'), charter());
    expect(fix).toContain('the grant does not name it');
    expect(fix).toContain('have the owner add `127.0.0.1:6379` to `grant.network.allow`');
  });

  it('a public host from an open box, and the cases it leaves alone', () => {
    expect(environmentFix(net('getaddrinfo EAI_AGAIN api.example.com'), charter())).toContain(
      'could not reach api.example.com',
    );
    expect(environmentFix({ rule: 'missing_tool', excerpt: 'x' }, charter())).toBeUndefined();
    expect(environmentFix(net('ENOTFOUND x.dev'), undefined)).toBeUndefined();
  });
});

describe('through the bridge: the diagnosis carries the exact fix and still blocks', () => {
  it('a closed box with a network failure blocks with the owner-only fix', async () => {
    const goals = new Map<string, Array<[string, Record<string, unknown>]>>([
      ['goal-1', [['error', { error: 'getaddrinfo ENOTFOUND registry.npmjs.org', code: 'x' }]]],
    ]);
    const w = world('yolo', {
      versions: [V0],
      diagnoseReads: {
        goal: (id) => (goals.has(id) ? { status: 'failed' } : null),
        events: (id): DiagnoseGoalEvent[] =>
          (goals.get(id) ?? []).map(([eventType, payload], i) => ({
            eventType,
            payload,
            createdAt: i,
          })),
      },
    });
    const c: MissionCharter = { ...w.c, workspace: { ...w.c.workspace, network: 'none' } };
    expect(await w.versions.advance(w.h.mission(), w.c)).toEqual({ locked: 'v0' });
    w.h.store.insertBacklogItem({
      id: 'p1',
      missionId: 'm1',
      versionId: 'v0',
      sourceKind: 'plan',
      title: 'Streak counter',
      bodyMd: 'Build it',
      kind: 'other',
      rank: 1,
    });
    await w.h.bridge.run(w.h.mission(), c);
    w.h.machine.settleBacklogForGoal('goal-1', 'failed', {
      status: 'failed',
      verificationLevel: null,
    });
    await w.h.bridge.run(w.h.mission(), c);
    const d = JSON.parse(
      w.h.store.listEvents('m1').find((e) => e.kind === 'item_diagnosed')?.payloadJson ?? '{}',
    );
    expect(d).toMatchObject({ cause: 'environment', rule: 'network', action: 'block' });
    expect(d.fix).toContain('set `workspace.network: open` in the mission file');
    expect(w.h.store.listBacklog('m1').find((i) => i.id === 'p1')?.state).toBe('failed');
  });
});
