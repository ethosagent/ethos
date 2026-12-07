import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';
import { missionsKeys } from '../../../features/missions/api/keys';
import {
  readSeen,
  type SeenStorage,
  seenKey,
  unseenReports,
  writeSeen,
} from '../../../features/missions/report-seen';

// Any rpc call from these rows other than `missions.reports` would be a session or message write;
// the proxy records every call so the test can assert there is none.
const calls = vi.hoisted(() => ({ paths: [] as string[] }));
vi.mock('../../../rpc', () => {
  const at = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, key) => at([...path, String(key)]),
      apply: () => {
        calls.paths.push(path.join('.'));
        return Promise.resolve({ reports: [] });
      },
    });
  return { rpc: at([]) };
});

import { MissionReportRows } from '../MissionReportRows';

const HERE = dirname(fileURLToPath(import.meta.url));
const NOW = new Date('2026-12-07T12:00:00.000Z');
const row = (id: string, sentAt: string, title = 'Grow signups') => ({
  id,
  missionId: 'm1',
  missionTitle: title,
  kind: 'daily' as const,
  bodyMd: `body of ${id}`,
  sentAt,
});

function fakeStorage(initial: Record<string, string> = {}): SeenStorage & {
  data: Record<string, string>;
} {
  const data = { ...initial };
  return {
    data,
    getItem: (k) => data[k] ?? null,
    setItem: (k, v) => {
      data[k] = v;
    },
  };
}

function render(reports: ReturnType<typeof row>[], storage: SeenStorage | null): string {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(missionsKeys.reports('pm'), { reports });
  return renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client: qc },
      createElement(
        MemoryRouter,
        null,
        createElement(MissionReportRows, { personalityId: 'pm', storage, now: () => NOW }),
      ),
    ),
  );
}

describe('MissionReportRows', () => {
  it('renders the mission title, the body, Open mission and Dismiss', () => {
    const html = render([row('r1', '2026-12-07T08:00:00.000Z')], fakeStorage());
    expect(html).toContain('Report · Grow signups');
    expect(html).toContain('body of r1');
    expect(html).toContain('href="/p/pm/missions/m1"');
    expect(html).toContain('Open mission');
    expect(html).toContain('Dismiss');
    expect(html).toContain('data-mission-report="r1"');
  });

  it('renders nothing when there are no reports', () => {
    expect(render([], fakeStorage())).toBe('');
  });

  it('with no cursor shows only the last 24 hours', () => {
    const html = render(
      [row('new', '2026-12-07T08:00:00.000Z'), row('old', '2026-12-05T08:00:00.000Z')],
      fakeStorage(),
    );
    expect(html).toContain('data-mission-report="new"');
    expect(html).not.toContain('data-mission-report="old"');
  });

  it('a stored cursor hides every row sent at or before it', () => {
    const storage = fakeStorage({ [seenKey('pm')]: '2026-12-07T08:00:00.000Z' });
    const html = render(
      [row('later', '2026-12-07T09:00:00.000Z'), row('edge', '2026-12-07T08:00:00.000Z')],
      storage,
    );
    expect(html).toContain('data-mission-report="later"');
    expect(html).not.toContain('data-mission-report="edge"');
  });

  it('makes no session or message call', () => {
    render([row('r1', '2026-12-07T08:00:00.000Z')], fakeStorage());
    expect(calls.paths.filter((p) => p.startsWith('sessions') || p.includes('chat'))).toEqual([]);
    const source = readFileSync(join(HERE, '..', 'MissionReportRows.tsx'), 'utf8');
    expect(source).not.toMatch(/chat-reducer|useChat|sessions\/api|rpc\.sessions/);
  });
});

describe('report cursor', () => {
  it('dismiss writes the sentAt as an ISO cursor and moves it forward only', () => {
    const storage = fakeStorage();
    expect(writeSeen(storage, 'pm', '2026-12-07T08:00:00.000Z')).toBe('2026-12-07T08:00:00.000Z');
    expect(storage.data[seenKey('pm')]).toBe('2026-12-07T08:00:00.000Z');
    expect(writeSeen(storage, 'pm', '2026-12-06T08:00:00.000Z')).toBe('2026-12-07T08:00:00.000Z');
    expect(storage.data[seenKey('pm')]).toBe('2026-12-07T08:00:00.000Z');
    expect(seenKey('pm')).toBe('ethos.missionReports.seen.pm');
  });

  it('a stored value that is not an ISO time is no cursor', () => {
    for (const bad of ['yesterday', '', '{"a":1}', '42']) {
      expect(readSeen(fakeStorage({ [seenKey('pm')]: bad }), 'pm'), bad).toBeNull();
    }
    expect(readSeen(null, 'pm')).toBeNull();
  });

  it('dismissing the newest hides it and everything older, and keeps newer rows', () => {
    const rows = [
      row('c', '2026-12-07T10:00:00.000Z'),
      row('b', '2026-12-07T09:00:00.000Z'),
      row('a', '2026-12-07T08:00:00.000Z'),
    ];
    expect(unseenReports(rows, '2026-12-07T09:00:00.000Z', NOW).map((r) => r.id)).toEqual(['c']);
    expect(unseenReports(rows, '2026-12-07T10:00:00.000Z', NOW)).toEqual([]);
  });
});

describe('Chat mounts the rows per personality', () => {
  it('renders MissionReportRows with key={personalityId} so the seen cursor re-reads on a switch', () => {
    const chat = readFileSync(join(HERE, '..', '..', '..', 'pages', 'Chat.tsx'), 'utf8');
    expect(chat).toContain(
      '<MissionReportRows key={personalityId} personalityId={personalityId} />',
    );
  });
});
