import type { Mission, MissionReport } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { type LocalInboxView, listLocalReports } from '../tell/local-inbox';

interface Seed {
  id: string;
  missionId: string;
  state?: MissionReport['state'];
  deliveryRef?: string | null;
  bodyMd?: string | null;
  sentAt?: string | null;
}

function viewOf(
  missions: Array<{ id: string; personalityId: string; title: string }>,
  seeds: Seed[],
) {
  const view: LocalInboxView = {
    listMissions: (f) =>
      missions.filter(
        (m) => f?.personalityId === undefined || m.personalityId === f.personalityId,
      ) as Mission[],
    listReports: (id) =>
      seeds
        .filter((s) => s.missionId === id)
        .map((s) => ({
          id: s.id,
          missionId: s.missionId,
          kind: 'daily',
          state: s.state ?? 'sent',
          deliveryRef: s.deliveryRef === undefined ? 'local' : s.deliveryRef,
          bodyMd: s.bodyMd === undefined ? `body ${s.id}` : s.bodyMd,
          sentAt: s.sentAt === undefined ? '2026-12-02T08:00:00.000Z' : s.sentAt,
        })) as MissionReport[],
  };
  return view;
}

const M = [
  { id: 'm1', personalityId: 'engineer', title: 'Ship it' },
  { id: 'm2', personalityId: 'writer', title: 'Draft it' },
];

describe('listLocalReports', () => {
  it('lists only sent local rows with a body and a sent_at', () => {
    const view = viewOf(M, [
      { id: 'ok', missionId: 'm1' },
      { id: 'owed', missionId: 'm1', state: 'owed' },
      { id: 'failed', missionId: 'm1', state: 'failed' },
      { id: 'skipped', missionId: 'm1', state: 'skipped_empty' },
      { id: 'composed', missionId: 'm1', state: 'composed' },
      { id: 'external', missionId: 'm1', deliveryRef: 'telegram:42' },
      { id: 'held', missionId: 'm1', sentAt: null },
      { id: 'nobody', missionId: 'm1', bodyMd: '' },
      { id: 'nullbody', missionId: 'm1', bodyMd: null },
    ]);
    const out = listLocalReports(view, { personalityId: 'engineer' });
    expect(out.map((r) => r.id)).toEqual(['ok']);
    expect(out[0]).toEqual({
      id: 'ok',
      missionId: 'm1',
      missionTitle: 'Ship it',
      kind: 'daily',
      bodyMd: 'body ok',
      sentAt: '2026-12-02T08:00:00.000Z',
    });
  });

  it('filters by personality', () => {
    const view = viewOf(M, [
      { id: 'a', missionId: 'm1' },
      { id: 'b', missionId: 'm2' },
    ]);
    expect(listLocalReports(view, { personalityId: 'writer' }).map((r) => r.id)).toEqual(['b']);
    expect(listLocalReports(view, { personalityId: 'nobody' })).toEqual([]);
  });

  it('since is exclusive', () => {
    const view = viewOf(M, [
      { id: 'old', missionId: 'm1', sentAt: '2026-12-01T08:00:00.000Z' },
      { id: 'edge', missionId: 'm1', sentAt: '2026-12-02T08:00:00.000Z' },
      { id: 'new', missionId: 'm1', sentAt: '2026-12-03T08:00:00.000Z' },
    ]);
    const out = listLocalReports(view, {
      personalityId: 'engineer',
      since: '2026-12-02T08:00:00.000Z',
    });
    expect(out.map((r) => r.id)).toEqual(['new']);
  });

  it('orders newest first across missions, ties by id descending', () => {
    const view = viewOf(
      [...M, { id: 'm3', personalityId: 'engineer', title: 'Other' }],
      [
        { id: 'a', missionId: 'm1', sentAt: '2026-12-02T08:00:00.000Z' },
        { id: 'c', missionId: 'm3', sentAt: '2026-12-02T08:00:00.000Z' },
        { id: 'z', missionId: 'm1', sentAt: '2026-12-01T08:00:00.000Z' },
        { id: 'n', missionId: 'm3', sentAt: '2026-12-04T08:00:00.000Z' },
      ],
    );
    expect(listLocalReports(view, { personalityId: 'engineer' }).map((r) => r.id)).toEqual([
      'n',
      'c',
      'a',
      'z',
    ]);
  });

  it('caps the limit: default 20, max 50, min 1', () => {
    const seeds = Array.from({ length: 70 }, (_, i) => ({
      id: `r${String(i).padStart(2, '0')}`,
      missionId: 'm1',
      sentAt: `2026-12-02T08:${String(i % 60).padStart(2, '0')}:00.000Z`,
    }));
    const view = viewOf(M, seeds);
    expect(listLocalReports(view, { personalityId: 'engineer' })).toHaveLength(20);
    expect(listLocalReports(view, { personalityId: 'engineer', limit: 500 })).toHaveLength(50);
    expect(listLocalReports(view, { personalityId: 'engineer', limit: 3 })).toHaveLength(3);
    expect(listLocalReports(view, { personalityId: 'engineer', limit: 0 })).toHaveLength(1);
  });
});
