import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { App as AntApp } from 'antd';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { describe, expect, it } from 'vitest';
import { StopConfirm } from '../../components/missions/StopConfirm';
import { missionsKeys } from '../../features/missions/api/keys';
import { personalityKeys } from '../../features/personalities/api/keys';
import { resolveBreadcrumb } from '../../lib/scopeNav';
import { MissionDetail } from '../MissionDetail';
import { Missions } from '../Missions';

// plan missions Task 1.10: the personality's mission page. Static markup like `missions-parity.test.ts`
// (vitest only globs `*.test.ts`, so a `.tsx` test would never run).

const HERE = dirname(fileURLToPath(import.meta.url));

const row = (over: Record<string, unknown>) => ({
  id: 'm1',
  personalityId: 'pm',
  personalityName: 'PM',
  title: 'Grow signups',
  state: 'active',
  level: 0,
  mode: 'standard',
  levelLabel: 'Plans only',
  levelMeans: 'Nothing is shipped.',
  modeLabel: 'Asks you',
  pausedReason: null,
  pausedReasonCode: null,
  stopReason: null,
  stopReasonCode: null,
  updatedAt: '2026-12-06T00:00:00.000Z',
  ideasProposed: 0,
  status: { sentence: 'PM is planning Grow signups. Nothing is shipped.', verb: 'Review ideas' },
  ...over,
});
const PETS = row({
  id: 'm2',
  title: 'Pet Tracker',
  personalityId: 'coach',
  personalityName: 'Coach',
  state: 'draft',
  status: { sentence: 'Pet Tracker is a draft. Coach has not started.', verb: 'Start' },
});
const SAME_PERSONALITY = row({
  id: 'm3',
  title: 'Newsletter',
  status: { sentence: 'PM is planning Newsletter. Nothing is shipped.', verb: 'Review ideas' },
});

const PERSONALITIES = {
  items: [
    { id: 'pm', name: 'PM' },
    { id: 'coach', name: 'Coach' },
    { id: 'writer', name: 'Writer' },
  ],
};

function client(missions: unknown[]): QueryClient {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(missionsKeys.list(), { enabled: true, missions });
  qc.setQueryData(missionsKeys.settings(), { settings: {}, sha256: 's', levels: [], modes: [] });
  qc.setQueryData(personalityKeys.list(), PERSONALITIES);
  qc.setQueryData(missionsKeys.detail('m1'), {
    mission: row({}),
    charterYaml: '{}',
    charter: { id: 'm1' },
    charterSha256: 'abc',
    charterFileSha256: 'filesha',
    runsOn: {
      model: null,
      sandbox: { provider: null, source: 'none' },
      codingAgent: { name: 'claude', source: 'machine default' },
      judge: null,
      line: 'Model: x',
    },
    ideas: [],
    reports: [],
    actions: [],
    charterLevel: 0,
  });
  qc.setQueryData(missionsKeys.timeline('m1'), {
    events: [
      {
        id: 'e1',
        parentId: null,
        kind: 'fyi',
        actor: 'mission:m1',
        at: 't1',
        refStore: null,
        refId: null,
        redacted: false,
        payloadJson: '{}',
      },
      {
        id: 'e2',
        parentId: null,
        kind: 'decision',
        actor: 'mission:m1',
        at: 't2',
        refStore: null,
        refId: null,
        redacted: false,
        payloadJson: '{}',
      },
      {
        id: 'e3',
        parentId: null,
        kind: 'action',
        actor: 'web:admin',
        at: 't3',
        refStore: null,
        refId: null,
        redacted: false,
        payloadJson: '{}',
      },
      {
        id: 'e4',
        parentId: null,
        kind: 'report',
        actor: 'mission:m1',
        at: 't4',
        refStore: null,
        refId: null,
        redacted: false,
        payloadJson: '{}',
      },
    ],
  });
  return qc;
}

function at(
  url: string,
  routePath: string,
  element: ReturnType<typeof createElement>,
  qc: QueryClient,
) {
  return renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client: qc },
      createElement(
        AntApp,
        null,
        createElement(
          MemoryRouter,
          { initialEntries: [url] },
          createElement(Routes, null, createElement(Route, { path: routePath, element })),
        ),
      ),
    ),
  );
}

describe('the personality mission page (workspace route /p/:personalityId/missions)', () => {
  it('lists only that personality missions, as rows linked under the personality', () => {
    const html = at(
      '/p/pm/missions',
      '/p/:personalityId/missions',
      createElement(Missions),
      client([row({}), PETS, SAME_PERSONALITY]),
    );
    expect(html).toContain('data-mission-id="m1"');
    expect(html).toContain('data-mission-id="m3"');
    expect(html).not.toContain('data-mission-id="m2"');
    expect(html).toContain('href="/p/pm/missions/m1"');
    // two missions on one personality are told apart by title, each with its own sentence
    expect(html).toContain('PM is planning Grow signups. Nothing is shipped.');
    expect(html).toContain('PM is planning Newsletter. Nothing is shipped.');
    // rows, not cards
    expect(html).not.toContain('card');
  });

  it('an empty personality says "<Name> has no mission." and offers New mission', () => {
    const html = at(
      '/p/writer/missions',
      '/p/:personalityId/missions',
      createElement(Missions),
      client([row({})]),
    );
    expect(html).toContain('Writer has no mission.');
    expect(html).toContain('data-mission-action="new-mission"');
    expect(html).toContain('New mission');
    expect(html).not.toContain('data-mission-id');
  });
});

describe('the library list (route /missions)', () => {
  it('groups missions by personality, each group headed by that personality', () => {
    const html = at(
      '/missions',
      '/missions',
      createElement(Missions),
      client([row({}), PETS, SAME_PERSONALITY]),
    );
    expect(html).toContain('data-mission-group="pm"');
    expect(html).toContain('data-mission-group="coach"');
    expect(html.indexOf('data-mission-group="pm"')).toBeLessThan(
      html.indexOf('data-mission-id="m1"'),
    );
    expect(html.indexOf('data-mission-id="m1"')).toBeLessThan(html.indexOf('data-mission-id="m3"'));
    expect(html.indexOf('data-mission-id="m3"')).toBeLessThan(
      html.indexOf('data-mission-group="coach"'),
    );
    expect(html).toContain('href="/missions/m2"');
  });
});

describe('the mission page order', () => {
  const detail = (url: string, path: string) =>
    at(url, path, createElement(MissionDetail), client([row({})]));

  for (const [url, path] of [
    ['/p/pm/missions/m1', '/p/:personalityId/missions/:id'],
    ['/missions/m1', '/missions/:id'],
  ] as const) {
    it(`${path}: mark, name, title, the sentence, one primary button, then tabs`, () => {
      const html = detail(url, path);
      const order = [
        'data-mission-personality="pm"',
        'mission-personality-name',
        'class="mission-title"',
        'data-mission-sentence',
        'data-mission-primary',
        'data-mission-tab="ideas"',
      ].map((marker) => html.indexOf(marker));
      for (const i of order) expect(i).toBeGreaterThan(-1);
      expect([...order].sort((a, b) => a - b)).toEqual(order);
      expect(html.match(/data-mission-primary(?![-\w])/g)).toHaveLength(1);
      expect(html).toContain('PM is planning Grow signups. Nothing is shipped.');
      // the verb is the server's, on the primary button
      expect(html).toMatch(/data-mission-primary[^>]*>Review ideas</);
    });
  }

  it('shows the last three changes, newest first, attributed to the personality', () => {
    const html = detail('/missions/m1', '/missions/:id');
    expect(html).not.toContain('data-recent-event="e1"');
    expect(html.indexOf('data-recent-event="e4"')).toBeLessThan(
      html.indexOf('data-recent-event="e3"'),
    );
    expect(html).toContain('Report sent');
    expect(html).toContain('You made a change');
    expect(html).not.toContain('web:admin · action');
  });

  it('puts the Runs on line after the primary button', () => {
    const html = detail('/missions/m1', '/missions/:id');
    expect(html.indexOf('data-mission-runs-on')).toBeGreaterThan(
      html.indexOf('data-mission-primary'),
    );
  });
});

describe('Stop asks first', () => {
  it('the confirm says the stop is permanent and the id cannot be reused', () => {
    const html = renderToStaticMarkup(
      createElement(StopConfirm, { pending: false, onConfirm: () => {}, onCancel: () => {} }),
    );
    expect(html).toContain('Stopping is permanent');
    expect(html).toContain('its id cannot be reused');
    expect(html).toContain('data-mission-action="confirm-stop"');
  });

  it('the Stop button only opens the confirm; the stop RPC is called from the confirm alone', () => {
    const source = readFileSync(join(HERE, '..', 'MissionDetail.tsx'), 'utf8');
    expect(source.match(/control\.stop\.mutate/g)).toHaveLength(1);
    const confirm = source.slice(source.indexOf('<StopConfirm'));
    expect(confirm.indexOf('control.stop.mutate')).toBeGreaterThan(-1);
    const stopButton = source.slice(
      source.indexOf('data-mission-verb="stop"'),
      source.indexOf('data-mission-verb="export"'),
    );
    expect(stopButton).toContain('setConfirmingStop(true)');
    expect(stopButton).not.toContain('mutate');
  });
});

describe('routes and nav', () => {
  it('names the workspace pane Missions and the library pane All missions', () => {
    expect(resolveBreadcrumb('/p/pm/missions', 'PM')?.paneLabel).toBe('Missions');
    expect(resolveBreadcrumb('/p/pm/missions/m1', 'PM')?.paneLabel).toBe('Missions');
    expect(resolveBreadcrumb('/missions', null)?.paneLabel).toBe('All missions');
  });

  it('App registers /p/:personalityId/missions (and its detail) beside initiatives, and /missions', () => {
    const app = readFileSync(join(HERE, '..', '..', 'App.tsx'), 'utf8');
    expect(app).toContain("{ path: 'missions', element: <Missions /> }");
    expect(app).toContain("{ path: 'missions/:id', element: <MissionDetail /> }");
    expect(app).toContain('<Route path="/missions" element={<Missions />} />');
    expect(app).toContain('<Route path="/missions/:id" element={<MissionDetail />} />');
    expect(app.indexOf("path: 'initiatives'")).toBeLessThan(app.indexOf("path: 'missions'"));
  });
});
