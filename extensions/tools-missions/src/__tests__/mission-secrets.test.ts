// Safety envelope row "Credentials are per mission and short-lived" (plan/phases/missions.md):
// the token is asked for per call, per mission, per repo, and never lands in a persisted row.
import type { Tool } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { createPrOpenTool } from '../pr';
import { ctx, fakeGithub, fakePrLedger, json } from './fixtures';

describe('pr_open credentials', () => {
  function setup() {
    const l = fakePrLedger();
    const gh = fakeGithub(() =>
      json(201, { number: 1, html_url: 'https://github.com/x/y/pull/1' }),
    );
    const asked: Array<[string, string]> = [];
    let mission = 'm1';
    const tool = createPrOpenTool({
      ledger: l.ledger,
      tokens: {
        async tokenFor(missionId, repo) {
          asked.push([missionId, repo]);
          return `tok-${missionId}-${repo.replace('/', '_')}-${asked.length}`;
        },
      },
      resolveMission: () => ({ missionId: mission }),
      net: gh.net,
    }) as Tool;
    return { tool, asked, setMission: (m: string) => (mission = m), ...l, ...gh };
  }
  const args = (repo: string) => ({ repo, head: 'feat/x', base: 'main', title: 't', body: 'b' });

  it('asks the port per call with the mission and the repo passed, and sends exactly that token', async () => {
    const s = setup();
    await s.tool.execute(args('acme/app'), ctx());
    await s.tool.execute(args('acme/other'), ctx());
    s.setMission('m2');
    await s.tool.execute(args('acme/app'), ctx());
    expect(s.asked).toEqual([
      ['m1', 'acme/app'],
      ['m1', 'acme/other'],
      ['m2', 'acme/app'],
    ]);
    expect(s.calls.map((c) => c.headers.authorization)).toEqual([
      'Bearer tok-m1-acme_app-1',
      'Bearer tok-m1-acme_other-2',
      'Bearer tok-m2-acme_app-3',
    ]);
    expect(s.calls.map((c) => c.url)).toEqual([
      'https://api.github.com/repos/acme/app/pulls',
      'https://api.github.com/repos/acme/other/pulls',
      'https://api.github.com/repos/acme/app/pulls',
    ]);
  });

  it('no token appears in any persisted row or any tool result', async () => {
    const s = setup();
    const results = [
      await s.tool.execute(args('acme/app'), ctx()),
      await s.tool.execute(args('acme/other'), ctx()),
    ];
    const everything = JSON.stringify([[...s.rows.values()], results]);
    expect(everything).not.toMatch(/tok-m1/);
    expect(everything).not.toMatch(/bearer/i);
  });
});
