import { describe, expect, it } from 'vitest';
import { parseMissionOwnerChannel } from '../tell/reporter';
import { reporterSetup } from './reporter-fixtures';

describe('Tell: owner_channel local (D19)', () => {
  it('stores the report as sent with delivery_ref local and calls no external adapter', async () => {
    const s = await reporterSetup({
      channel: 'local',
      notify: () => {
        throw new Error('an adapter was called');
      },
    });
    s.at(0, '08:31');
    await s.reporter.maybeReport(s.row(), s.charter);
    expect(s.sent).toEqual([]);
    expect(s.errors).toEqual([]);
    expect(s.reports()[0]).toMatchObject({ state: 'sent', deliveryRef: 'local' });
  });

  it('local needs no notify at all', async () => {
    const s = await reporterSetup({ channel: 'local', notify: 'none' });
    s.at(0, '08:31');
    await s.reporter.maybeReport(s.row(), s.charter);
    const [report] = s.reports();
    expect(report).toMatchObject({ state: 'sent', deliveryRef: 'local' });
    expect(report?.sentAt).not.toBeNull();
    expect(report?.bodyMd).toContain('shipped a thing');
    expect(s.sent).toEqual([]);
  });

  it('a mission with no delivery block delivers locally', async () => {
    const s = await reporterSetup({ channel: null, notify: 'none' });
    s.at(0, '08:31');
    await s.reporter.maybeReport(s.row(), s.charter);
    expect(s.reports()[0]).toMatchObject({ state: 'sent', deliveryRef: 'local' });
  });

  it('parseMissionOwnerChannel accepts local or <platform>:<chatId> and nothing else', () => {
    expect(parseMissionOwnerChannel('local')).toEqual({ kind: 'local' });
    expect(parseMissionOwnerChannel('telegram:12345')).toEqual({
      kind: 'external',
      platform: 'telegram',
      chatId: '12345',
    });
    expect(parseMissionOwnerChannel('slack:C1:thread')).toEqual({
      kind: 'external',
      platform: 'slack',
      chatId: 'C1:thread',
    });
    for (const bad of ['', 'telegram', 'telegram:', ':123', 'Local', ' local', 'web']) {
      expect(parseMissionOwnerChannel(bad), JSON.stringify(bad)).toBeNull();
    }
  });
});
