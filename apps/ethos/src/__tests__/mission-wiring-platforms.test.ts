// Task 2.6b: every adapter's tap goes through the ONE owner-only handler
// (apps/ethos/src/lib/mission-wiring.ts `createMissionTapHandler`); no adapter decides ownership.
// The adapters' own tests pin that each surfaces the tapper's id (extensions/platform-slack/src/
// __tests__/mission-adapter.test.ts, platform-telegram's, platform-discord/src/__tests__/
// mission-card.test.ts). Here the real handler is wired the way `bindInitiativeHostFor` does it,
// one fake adapter per chat platform, with a different owner on each.

import type { MissionCardAction } from '@ethosagent/types';
import { describe, expect, it, vi } from 'vitest';
import {
  createMissionTapHandler,
  type MissionTapDeps,
  wireMissionAdapters,
} from '../lib/mission-wiring';

const OWNERS: Record<string, string> = {
  slack: 'U-slack-owner',
  telegram: '4242',
  discord: '9000',
};
const PLATFORMS = Object.keys(OWNERS);

type Tap = (e: {
  action: MissionCardAction;
  userId: string | undefined;
  reply: (text: string) => Promise<boolean>;
}) => unknown;

function setup() {
  const missions = {
    answerQuestion: vi.fn<MissionTapDeps['missions']['answerQuestion']>(async () => ({
      ok: true,
      kind: 'answered',
      label: 'Allow once',
    })),
    recordRefusedTap: vi.fn<MissionTapDeps['missions']['recordRefusedTap']>(async () => undefined),
    undoAction: vi.fn<MissionTapDeps['missions']['undoAction']>(async () => ({
      ok: true,
      action: { id: 'act2', class: 'undo', parentActionId: 'act1', state: 'done' },
    })),
    transition: vi.fn<MissionTapDeps['missions']['transition']>(async () => ({}) as never),
    open: vi.fn<MissionTapDeps['missions']['open']>(
      async () => ({ view: { getMission: () => ({ state: 'active' }) } }) as never,
    ),
  };
  const handle = createMissionTapHandler({
    missions,
    ownerTarget: (platform) => OWNERS[platform],
  });
  const taps = new Map<string, Tap>();
  const adapters = PLATFORMS.map((p) => ({
    id: `${p}:bot1`,
    onMissionAction: (h: Tap) => void taps.set(p, h),
  }));
  expect(wireMissionAdapters(handle, adapters)).toBe(PLATFORMS.length);
  const said: string[] = [];
  const fire = async (platform: string, action: MissionCardAction, userId: string | undefined) => {
    await taps.get(platform)?.({
      action,
      userId,
      reply: async (t) => {
        said.push(t);
        return true;
      },
    });
  };
  return { missions, fire, said };
}

describe.each(PLATFORMS)('%s', (platform) => {
  it(`a non-owner tap on ${platform} is refused`, async () => {
    const s = setup();
    await s.fire(platform, { verb: 'answer', target: 'q1', option: 0 }, 'U-bystander');
    expect(s.missions.answerQuestion).not.toHaveBeenCalled();
    expect(s.missions.recordRefusedTap).toHaveBeenCalledTimes(1);
    expect(s.missions.recordRefusedTap).toHaveBeenCalledWith({
      questionId: 'q1',
      platform,
      userId: 'U-bystander',
    });
    expect(s.said).toEqual(['Only the owner can decide this.']);
  });

  it(`the owner of another platform cannot decide on ${platform}`, async () => {
    const s = setup();
    for (const other of PLATFORMS.filter((p) => p !== platform)) {
      await s.fire(platform, { verb: 'skip', target: 'q1' }, OWNERS[other]);
    }
    expect(s.missions.answerQuestion).not.toHaveBeenCalled();
    expect(s.missions.recordRefusedTap).toHaveBeenCalledTimes(PLATFORMS.length - 1);
  });

  it(`the owner on ${platform} answers as owner:${platform}:<user>, and the FYI undo targets the fyi id`, async () => {
    const s = setup();
    await s.fire(platform, { verb: 'answer', target: 'q1', option: 1 }, OWNERS[platform]);
    expect(s.missions.answerQuestion).toHaveBeenCalledWith({
      questionId: 'q1',
      option: 1,
      actor: `owner:${platform}:${OWNERS[platform]}`,
    });
    s.missions.answerQuestion.mockClear();
    await s.fire(platform, { verb: 'undo', target: 'fyi-3' }, OWNERS[platform]);
    expect(s.missions.answerQuestion).toHaveBeenCalledWith({
      questionId: 'fyi-3',
      option: 'undo',
      actor: `owner:${platform}:${OWNERS[platform]}`,
    });
  });
});
