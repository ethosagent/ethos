import { describe, expect, it } from 'vitest';
import {
  DEFAULT_GOAL_USD,
  describeCharterDiff,
  describeWidening,
  goalCapUsd,
  parseCharter,
} from '../charter';
import { CHAT, charterDoc, makeService, OWNER, yamlOf } from './fixtures';

// `grant.spend.usd_per_goal`: the cap one goal may spend. Enforcers: `MissionCharterSchema`
// (`goal_cap_above_day`), `widerSpend` (a raise widens), `goalCapUsd` (the default and the clamp).
const y = (spend: Record<string, number>) =>
  yamlOf(charterDoc({ workspace: { provider: 'e2b' }, grant: { spend } }));
const g = (spend: Record<string, number>) =>
  ({ level: 0, mode: 'standard', grant: { spend } }) as Parameters<typeof describeWidening>[0];
const FILE = '/home/.ethos/missions/habit-coach/charter.yaml';

describe('grant.spend.usd_per_goal', () => {
  it('a valid value parses', () => {
    const r = parseCharter(y({ usd_per_day: 10, usd_per_goal: 5 }));
    expect(r.ok && r.charter.grant.spend?.usd_per_goal).toBe(5);
  });

  it('zero and negative values are refused', () => {
    expect(parseCharter(y({ usd_per_day: 10, usd_per_goal: 0 })).ok).toBe(false);
    expect(parseCharter(y({ usd_per_day: 10, usd_per_goal: -1 })).ok).toBe(false);
  });

  it('a value over usd_per_day is refused with goal_cap_above_day', () => {
    const r = parseCharter(y({ usd_per_day: 4, usd_per_goal: 5 }));
    expect(r.ok).toBe(false);
    expect(!r.ok && r.issues.map((i) => i.code)).toContain('goal_cap_above_day');
    expect(parseCharter(y({ usd_per_day: 5, usd_per_goal: 5 })).ok).toBe(true);
  });
});

describe('raising usd_per_goal is a widening', () => {
  it('raising, or adding it above the default, widens; lowering or adding below does not', () => {
    const base = { usd_per_day: 10 };
    expect(
      describeWidening(g({ ...base, usd_per_goal: 4 }), g({ ...base, usd_per_goal: 6 })),
    ).toEqual(['grant.spend']);
    expect(describeWidening(g(base), g({ ...base, usd_per_goal: 6 }))).toEqual(['grant.spend']);
    expect(
      describeWidening(g({ ...base, usd_per_goal: 6 }), g({ ...base, usd_per_goal: 4 })),
    ).toEqual([]);
    expect(describeWidening(g(base), g({ ...base, usd_per_goal: 2 }))).toEqual([]);
    expect(describeWidening(g({ ...base, usd_per_goal: 6 }), g(base))).toEqual([]);
  });

  it('removing a value that was above the default widens back to nothing wider than the default', () => {
    // 6 -> absent falls to the default 3: a narrowing. 2 -> absent rises to 3: a widening.
    expect(
      describeWidening(g({ usd_per_day: 10, usd_per_goal: 2 }), g({ usd_per_day: 10 })),
    ).toEqual(['grant.spend']);
  });

  it('the owner diff shows the cap in words', () => {
    const d = describeCharterDiff(g({ usd_per_day: 10 }), g({ usd_per_day: 10, usd_per_goal: 6 }));
    expect(d.rows.find((r) => r.label === 'Spend per day')?.after).toBe('$10 a day, $6 per goal');
  });

  it('a model actor cannot widen it; the owner can, with confirmation', async () => {
    const { service, store } = makeService();
    await service.save({ yaml: y({ usd_per_day: 10 }), actor: OWNER });
    const sha = store.getMission('habit-coach')?.charterSha256;
    const chat = await service.save({
      yaml: y({ usd_per_day: 10, usd_per_goal: 6 }),
      actor: CHAT,
      confirmWiden: true,
      expectedCharterSha256: sha,
    });
    expect(!chat.ok && chat.code).toBe('widening_requires_owner');
    const unconfirmed = await service.save({
      yaml: y({ usd_per_day: 10, usd_per_goal: 6 }),
      actor: OWNER,
    });
    expect(!unconfirmed.ok && unconfirmed.code).toBe('widening_needs_confirmation');
    const ok = await service.save({
      yaml: y({ usd_per_day: 10, usd_per_goal: 6 }),
      actor: OWNER,
      confirmWiden: true,
    });
    expect(ok.ok).toBe(true);
    expect(FILE).toContain('habit-coach');
  });
});

describe('goalCapUsd: what one goal may spend', () => {
  it('the default is $3', () => {
    expect(DEFAULT_GOAL_USD).toBe(3);
    expect(goalCapUsd({ spend: { usd_per_day: 10 } })).toBe(3);
  });
  it('the default is clamped to usd_per_day and to one_off_max_usd', () => {
    expect(goalCapUsd({ spend: { usd_per_day: 2 } })).toBe(2);
    expect(goalCapUsd({ spend: { usd_per_day: 10, one_off_max_usd: 1.5 } })).toBe(1.5);
  });
  it('the charter value is used, as written', () => {
    expect(goalCapUsd({ spend: { usd_per_day: 10, usd_per_goal: 7 } })).toBe(7);
  });
  it('a charter value over one_off_max_usd is clamped to it, so no goal hold is refused as one_off_cap (finding 2)', () => {
    expect(goalCapUsd({ spend: { usd_per_day: 10, usd_per_goal: 7, one_off_max_usd: 4 } })).toBe(4);
    // The clamp is no widening: dropping the one-off cap later is.
    expect(parseCharter(y({ usd_per_day: 10, usd_per_goal: 7, one_off_max_usd: 4 })).ok).toBe(true);
  });
  it('no spend grant keeps the default, so the budget check still refuses it', () => {
    expect(goalCapUsd({})).toBe(3);
    expect(goalCapUsd(undefined)).toBe(3);
  });
});
