// Review S1: a report body is delivered only to the channel and audience it was composed for.
// Regression: a private DM body whose send failed must not be re-sent to a group after the owner
// moves `delivery.owner_channel`; the reporter composes again for the new target.

import { describe, expect, it } from 'vitest';
import { charterDoc, OWNER, yamlOf } from './fixtures';
import { reporterSetup } from './reporter-fixtures';

/** The turn's text without the mission-name header the reporter adds. */
const bodies = (sent: Array<{ text: string }>) => sent.map((x) => x.text.split('\n\n').pop());

const resave = async (s: Awaited<ReturnType<typeof reporterSetup>>, channel: string) => {
  const saved = await s.service.save({
    yaml: yamlOf(
      charterDoc({
        id: 'm1',
        level: 0,
        cadence: { report: '08:30', timezone: 'UTC' },
        delivery: { owner_channel: channel },
      }),
    ),
    actor: OWNER,
  });
  if (!saved.ok) throw new Error(saved.message);
};

describe('Tell: channel binding (review S1)', () => {
  it('a private DM body is not re-sent to a group after a channel change', async () => {
    let n = 0;
    const s = await reporterSetup({
      channel: 'telegram:42',
      ownerDm: (_p, chatId) => chatId === '42',
      body: () => `body-${++n}`,
      notify: async (_t, call) => call > 1,
    });
    s.shipped('Opened PR 1');
    s.at(0, '08:31');
    const runner = s.runner({ reporter: s.reporter, charters: s.service });
    await runner.tick();
    // Composed for the owner's DM (private); the send failed, so the row waits with its body.
    expect(bodies(s.sent)).toEqual(['body-1']);
    expect(s.reports()[0]).toMatchObject({
      state: 'composed',
      bodyMd: expect.stringContaining('body-1'),
      ownerChannel: 'telegram:42',
      audience: 'private',
    });

    await resave(s, 'telegram:-100');
    await runner.tick();

    // The old body never reached the group; a new turn ran for the shared audience.
    expect(bodies(s.sent.filter((x) => x.target.chatId === '-100'))).toEqual(['body-2']);
    expect(s.turns).toHaveLength(2);
    expect(s.turns[1]?.roomAudience).toBe('shared');
    expect(s.reports()[0]).toMatchObject({
      state: 'sent',
      bodyMd: expect.stringContaining('body-2'),
      ownerChannel: 'telegram:-100',
      audience: 'shared',
    });
  });

  it('the same channel keeps its stored body: no second turn', async () => {
    let n = 0;
    const s = await reporterSetup({
      channel: 'telegram:42',
      ownerDm: () => true,
      body: () => `body-${++n}`,
      notify: async (_t, call) => call > 1,
    });
    s.shipped('Opened PR 1');
    s.at(0, '08:31');
    const runner = s.runner({ reporter: s.reporter, charters: s.service });
    await runner.tick();
    await runner.tick();
    expect(s.turns).toHaveLength(1);
    expect(bodies(s.sent)).toEqual(['body-1', 'body-1']);
    expect(s.reports()[0]?.state).toBe('sent');
  });
});
