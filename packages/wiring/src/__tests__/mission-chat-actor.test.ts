// Task 2.5 review: `chatActorFor` is the actor a `mission_define` draft saves as. It is never an
// owner, never a real mission's id (`chat-` is reserved by the charter schema), and absent in a
// shared room.

import { isOwnerActor } from '@ethosagent/mission-runner';
import { describe, expect, it } from 'vitest';
import { chatActorFor } from '../compose-loop-missions';

describe('chatActorFor', () => {
  it('is mission:chat-<platform> and never an owner', () => {
    for (const platform of ['telegram', 'cli', 'web', 'Slack!', '']) {
      const actor = chatActorFor({ platform, roomAudience: 'private' });
      expect(actor).toMatch(/^mission:chat-[a-z0-9]+$/);
      expect(isOwnerActor(actor as never)).toBe(false);
    }
    expect(chatActorFor({ platform: 'telegram' })).toBe('mission:chat-telegram');
    expect(chatActorFor({ platform: '' })).toBe('mission:chat-chat');
  });

  it('is null in a shared room', () => {
    expect(chatActorFor({ platform: 'telegram', roomAudience: 'shared' })).toBeNull();
  });
});
