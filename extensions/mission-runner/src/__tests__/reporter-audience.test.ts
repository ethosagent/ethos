// Review S5: a report turn is `private` only for `local` and the owner's own DM.
import { describe, expect, it } from 'vitest';
import { reporterSetup } from './reporter-fixtures';

describe('Tell: report turn audience', () => {
  it('local runs private', async () => {
    const s = await reporterSetup({ channel: 'local' });
    s.at(0, '08:31');
    await s.reporter.maybeReport(s.row(), s.charter);
    expect(s.turns[0]?.roomAudience).toBe('private');
  });

  it("the owner's own DM runs private", async () => {
    const s = await reporterSetup({
      channel: 'telegram:42',
      ownerDm: (platform, chatId) => platform === 'telegram' && chatId === '42',
    });
    s.at(0, '08:31');
    await s.reporter.maybeReport(s.row(), s.charter);
    expect(s.turns[0]?.roomAudience).toBe('private');
  });

  it('any other chat, or no owner predicate, runs shared', async () => {
    const group = await reporterSetup({
      channel: 'telegram:-100999',
      ownerDm: (_p, chatId) => chatId === '42',
    });
    group.at(0, '08:31');
    await group.reporter.maybeReport(group.row(), group.charter);
    expect(group.turns[0]?.roomAudience).toBe('shared');

    const bare = await reporterSetup({ channel: 'discord:42' });
    bare.at(0, '08:31');
    await bare.reporter.maybeReport(bare.row(), bare.charter);
    expect(bare.turns[0]?.roomAudience).toBe('shared');
  });
});
