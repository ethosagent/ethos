// Task 2.5 review: the actor a `mission_define` chat draft saves as is `mission:chat-<platform>`
// (`chatActorFor`). `adoptByMission` and the ledger accept `mission:<id>` for the mission with that
// id, so a mission id in the `chat-` namespace would let a chat draft act as that mission.
// `MissionActor` is a frozen type, so the namespace is closed here, at the charter schema.

import { describe, expect, it } from 'vitest';
import { parseCharter } from '../charter';
import { charterDoc, yamlOf } from './fixtures';

const parse = (id: string) => parseCharter(yamlOf(charterDoc({ id, level: 0 })));

describe('charter id: the chat- namespace is reserved', () => {
  it('refuses an id starting with chat-', () => {
    for (const id of ['chat-telegram', 'chat-x', 'chat-']) {
      const parsed = parse(id);
      expect(parsed.ok, id).toBe(false);
      if (!parsed.ok) expect(JSON.stringify(parsed.issues)).toMatch(/reserved_id/);
    }
  });

  it('keeps every other id, including chat as a plain prefix word', () => {
    for (const id of ['m1', 'chatbot', 'my-chat-bot']) expect(parse(id).ok, id).toBe(true);
  });
});
