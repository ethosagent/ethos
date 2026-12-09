import { describe, expect, it } from 'vitest';
import {
  CONSTITUTION_MISSIONS_KEYS,
  type Constitution,
  type MissionActor,
  type MissionCharter,
} from '../index';

describe('mission contracts', () => {
  it('accepts a full MissionCharter literal', () => {
    const charter: MissionCharter = {
      id: 'habit-coach',
      title: 'Habit Coach',
      personality: 'engineer',
      outcome: 'A habit-coaching web app people pay for',
      north_star: { metric: 'weekly_active_users', target: 500 },
      level: 3,
      mode: 'yolo',
      workspace: { provider: 'e2b', coding_agent: 'claude' },
      versions: [{ id: 'v0', done_when: 'sign-up, check-in, live, e2e green' }],
      initiatives: ['habit-market-scan'],
      grant: {
        github: { org: 'mitesh-labs', repos: ['habit-*'], create: true },
        deploy: [
          { vercel: { projects: ['habit-*'] } },
          { local: { compose: 'c.yml', port: 3000 } },
        ],
        services: ['postgres-neon'],
        spend: { usd_per_day: 15, usd_total: 400, one_off_max_usd: 10 },
        hardline_allowed: [{ class: 'domain_purchase', max_usd: 15 }],
        network: { allow: ['localhost:3000'] },
      },
      cadence: {
        report: '08:30',
        milestone: 'instant',
        retro: 'fri 17:00',
        timezone: 'Europe/London',
      },
      triggers: [
        { github: { hook: 'habit-gh', events: ['ci_failed'] } },
        { git: ['ci_failed'] },
        {
          watch: { url: 'http://localhost:3000/health', every_minutes: 15, after: 'first_deploy' },
        },
      ],
      self_schedule: { max_pending: 5 },
      stop: { ends_on: '2027-03-01', plateau_days: 10 },
      breaker: { failed_deploys_24h: 2, reverts_24h: 3 },
      delivery: { owner_channel: 'telegram:12345' },
    };
    expect(charter.id).toBe('habit-coach');
  });

  it('MissionActor accepts mission:auto and rejects mission: with no suffix', () => {
    const ok: MissionActor[] = ['mission:auto', 'mission:habit-coach', 'owner:telegram:1', 'cli'];
    expect(ok).toHaveLength(4);
    // @ts-expect-error a mission actor needs an id after the colon
    const bad: MissionActor = 'mission:';
    expect(bad).toBe('mission:');
  });

  it('Constitution.missions is typed and CONSTITUTION_MISSIONS_KEYS has 5 members', () => {
    const c: Constitution = { missions: { enabled: true, maxLevel: 4 } };
    expect(c.missions?.enabled).toBe(true);
    expect(CONSTITUTION_MISSIONS_KEYS).toHaveLength(5);
  });
});
