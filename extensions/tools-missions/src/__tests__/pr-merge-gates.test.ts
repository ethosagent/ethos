// Task 3.1 review fixes for `pr_merge`: the verified sha, the CI signal (pagination, suites,
// mergeable_state), the mission's own PR and a base that moved before the PUT. Every refusal is
// answered before the PUT; the base re-read is inside the effect, so that one settles `failed`.
import { describe, expect, it } from 'vitest';
import {
  BASE_SHA,
  type CheckItem,
  HEAD,
  runTool as run,
  prMergeSetup as setup,
} from './merge-fixtures';

const ok: CheckItem = { status: 'completed', conclusion: 'success' };
const skipped: CheckItem = { status: 'completed', conclusion: 'skipped' };

describe('pr_merge verified sha', () => {
  it('asks verificationOf about the PR head it is about to merge (G-MSN-VERIFY)', async () => {
    const asked: unknown[] = [];
    const s = setup(
      {},
      {
        verificationOf: async (m) => {
          asked.push(m);
          return { level: 'verified', sha: HEAD };
        },
      },
    );
    expect(await run(s.tool)).toMatchObject({ ok: true });
    expect(asked).toEqual([{ missionId: 'm1', goalId: 'g1', sha: HEAD }]);
  });

  it('does not reach GitHub for a call with no goal', async () => {
    const s = setup({}, { resolveMission: () => ({ missionId: 'm1' }) });
    expect(await run(s.tool)).toMatchObject({
      ok: false,
      error: expect.stringContaining('not_verified'),
    });
    expect(s.calls).toEqual([]);
  });

  it('refuses when the verified sha is not the PR head, nothing recorded, no merge', async () => {
    const s = setup({}, {}, 2, 'verified', 'd'.repeat(40));
    expect(await run(s.tool)).toMatchObject({
      ok: false,
      error: expect.stringContaining('verified_sha_mismatch'),
    });
    expect(s.rows.size).toBe(0);
    expect(s.merges()).toHaveLength(0);
  });

  it('refuses a verification that names no sha (fail closed)', async () => {
    const s = setup({}, {}, 2, 'verified', null);
    expect(await run(s.tool)).toMatchObject({
      ok: false,
      error: expect.stringContaining('verified_sha_mismatch'),
    });
    expect(s.merges()).toHaveLength(0);
  });
});

describe('pr_merge CI signal', () => {
  it('follows check-run pages: a failure on page 2 of 130 runs blocks the merge', async () => {
    const runs = Array.from({ length: 130 }, () => ok);
    runs[110] = { status: 'completed', conclusion: 'failure' };
    const s = setup({ runs });
    expect(await run(s.tool)).toMatchObject({
      ok: false,
      error: expect.stringContaining('ci_not_green'),
    });
    const pages = s.calls.filter((c) => c.url.includes('/check-runs')).map((c) => c.url);
    expect(pages).toHaveLength(2);
    expect(pages[0]).toContain('per_page=100');
    expect(pages[0]).toContain('filter=latest');
    expect(s.merges()).toHaveLength(0);
  });

  it('merges when all 130 runs on both pages pass', async () => {
    const s = setup({ runs: Array.from({ length: 130 }, () => ok) });
    expect(await run(s.tool)).toMatchObject({ ok: true });
  });

  it('refuses past 10 pages instead of reading on', async () => {
    const s = setup({ runs: Array.from({ length: 1500 }, () => ok) });
    expect(await run(s.tool)).toMatchObject({
      ok: false,
      error: expect.stringContaining('ci_not_green'),
    });
    expect(s.calls.filter((c) => c.url.includes('/check-runs'))).toHaveLength(10);
  });

  it('a queued suite blocks the merge', async () => {
    const s = setup({ runs: [ok], suites: [ok, { status: 'queued', conclusion: null }] });
    expect(await run(s.tool)).toMatchObject({
      ok: false,
      error: expect.stringContaining('ci_not_green'),
    });
    expect(s.merges()).toHaveLength(0);
  });

  it('only skipped runs block the merge', async () => {
    // No combined status: skipped and neutral alone are not a success signal.
    const s = setup({
      runs: [skipped, { status: 'completed', conclusion: 'neutral' }],
      suites: [skipped],
      statusTotal: 0,
    });
    expect(await run(s.tool)).toMatchObject({
      ok: false,
      error: expect.stringContaining('ci_not_green'),
    });
    expect(s.merges()).toHaveLength(0);
  });

  it('mergeable_state blocked refuses', async () => {
    const s = setup({ pr: { mergeable_state: 'blocked' } });
    expect(await run(s.tool)).toMatchObject({
      ok: false,
      error: expect.stringContaining('not_mergeable'),
    });
    expect(s.rows.size).toBe(0);
    expect(s.merges()).toHaveLength(0);
  });
});

describe('pr_merge ownership and base', () => {
  it('refuses a PR the mission did not open with pr_open, nothing recorded', async () => {
    const seen: unknown[] = [];
    const s = setup(
      {},
      {
        ownPr: async (q) => {
          seen.push(q);
          return false;
        },
      },
    );
    expect(await run(s.tool)).toMatchObject({
      ok: false,
      error: expect.stringContaining('not_mission_pr'),
    });
    expect(seen).toEqual([{ missionId: 'm1', repo: 'acme/app', number: 7 }]);
    expect(s.rows.size).toBe(0);
    expect(s.merges()).toHaveLength(0);
  });

  it('refuses base_changed when the base moved between the checks and the PUT', async () => {
    const s = setup({ baseAfter: { ref: 'main', sha: 'e'.repeat(40) } });
    expect(await run(s.tool)).toMatchObject({ ok: false, error: 'base_changed' });
    expect(s.merges()).toHaveLength(0);
    expect([...s.rows.values()][0]?.state).toBe('failed');
  });

  it('refuses base_changed when the base branch itself differs', async () => {
    const s = setup({ baseAfter: { ref: 'release', sha: BASE_SHA } });
    expect(await run(s.tool)).toMatchObject({ ok: false, error: 'base_changed' });
    expect(s.merges()).toHaveLength(0);
  });
});
