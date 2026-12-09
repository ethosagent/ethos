import {
  MISSION_PHASE_ICONS,
  type MissionFeedRow,
  type MissionLiveItem,
} from '@ethosagent/web-contracts';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it } from 'vitest';
import { filterFeed, MissionFeed } from '../../components/missions/MissionFeed';
import { NowLine } from '../../components/missions/NowLine';
import { WorkRows, workTitle } from '../../components/missions/WorkRows';

// Plan B3: the mission page's live section. Static markup (vitest only globs `*.test.ts`). The phase
// word is the server's `label` and the icon is `MISSION_PHASE_ICONS`, the table `ethos missions watch`
// prints from (apps/ethos/src/commands/__tests__/missions-watch.test.ts pins the CLI side).

const item = (over: Partial<MissionLiveItem>): MissionLiveItem => ({
  n: 1,
  id: 'plan-a',
  title: 'Auth API',
  versionId: 'v1',
  state: 'in_goal',
  role: 'work',
  goalId: 'g1',
  phase: 'running',
  label: 'Running',
  attempt: 2,
  ...over,
});

const ITEMS: MissionLiveItem[] = [
  item({}),
  item({
    n: 2,
    id: 'plan-b',
    title: 'Billing',
    goalId: 'g2',
    phase: 'diagnosing',
    label: 'Diagnosing',
    reason: 'finding out why the goal failed',
  }),
  item({
    n: 3,
    id: 'plan-c',
    title: 'Export',
    goalId: null,
    state: 'rejected',
    phase: 'skipped',
    label: 'Skipped',
    reason: 'three runs failed',
  }),
  item({
    n: 4,
    id: 'vv-v1-x',
    title: 'Verify v1 on main',
    role: 'verify',
    goalId: 'g4',
    phase: 'not_started',
    label: 'Not started',
  }),
  item({
    n: 5,
    id: 'vfix-1',
    title: 'Fix the flaky test',
    role: 'fix',
    goalId: 'g5',
    phase: 'blocked',
    label: 'Blocked',
    ethosBug: true,
    reason: 'suspected Ethos bug: stream error',
  }),
];

const html = (node: ReturnType<typeof createElement>): string =>
  renderToStaticMarkup(createElement(MemoryRouter, null, node));

describe('WorkRows', () => {
  const out = html(createElement(WorkRows, { items: ITEMS }));

  it('a row shows n. title, the phase word with its icon, and Open goal to /goals/:id', () => {
    expect(out).toContain('1. Auth API');
    expect(out).toContain(`${MISSION_PHASE_ICONS.running}</span> Running · attempt 2`);
    expect(out).toContain('href="/goals/g1"');
    expect(out).toContain('data-work-phase="running"');
  });

  it('renders diagnosing, skipped (no goal, no link), Verification and Fix', () => {
    expect(out).toContain('data-work-phase="diagnosing"');
    expect(out).toContain('finding out why the goal failed');
    expect(out).toContain('data-work-phase="skipped"');
    expect(out).toContain('three runs failed');
    expect(out).not.toContain('data-work-goal="null"');
    expect(out).toContain('4. Verification: Verify v1 on main');
    expect(out).toContain('5. Fix: Fix the flaky test');
    expect(workTitle({ role: 'work', title: 'Auth API' })).toBe('Auth API');
  });

  it('an Ethos bug is an alert in the error tone with ✗ and a link to its goal', () => {
    expect(out).toContain('role="alert" class="mission-ethos-bug mission-tone-error"');
    expect(out).toMatch(/data-ethos-bug="vfix-1"><span aria-hidden="true">✗<\/span>/);
    expect(out).toContain('looks like an Ethos bug');
    expect(out).toContain('href="/goals/g5"');
  });

  it('an empty list says so', () => {
    expect(html(createElement(WorkRows, { items: [] }))).toContain('No work adopted yet.');
  });
});

describe('NowLine', () => {
  it('is the server sentence with the phase icon, in its tone', () => {
    const out = html(
      createElement(NowLine, {
        now: {
          sentence: "Item 1 'Auth API': running, attempt 2",
          tone: 'neutral',
          phase: 'running',
        },
      }),
    );
    expect(out).toContain('Now: Item 1 &#x27;Auth API&#x27;: running, attempt 2');
    expect(out).toContain('mission-tone-neutral');
    expect(out).toContain('⏳');
  });

  it('an Ethos bug reads in the error tone with ✗', () => {
    const out = html(
      createElement(NowLine, { now: { sentence: 'x', tone: 'error', phase: 'blocked' } }),
    );
    expect(out).toContain('mission-tone-error');
    expect(out).toContain('✗');
  });
});

describe('MissionFeed', () => {
  const rows: MissionFeedRow[] = [
    {
      id: 'f1',
      at: '1',
      category: 'work',
      tone: 'neutral',
      sentence: 'Item 1 started.',
      goalId: 'g1',
    },
    { id: 'f2', at: '2', category: 'decision', tone: 'neutral', sentence: 'The mission accepted.' },
    { id: 'f3', at: '3', category: 'landing', tone: 'success', sentence: 'Done: git_push main.' },
    { id: 'f4', at: '4', category: 'blocked', tone: 'warning', sentence: 'Blocked: x.' },
    { id: 'f5', at: '5', category: 'budget', tone: 'warning', sentence: 'Spend reached 80%.' },
  ];

  it('shows the five chips and every row, newest first', () => {
    const out = html(createElement(MissionFeed, { rows }));
    for (const chip of ['All', 'Decisions', 'Landing', 'Blocked', 'Budget']) {
      expect(out).toContain(`>${chip}</button>`);
    }
    expect(out.indexOf('Spend reached 80%.')).toBeLessThan(out.indexOf('Item 1 started.'));
    expect(out).toContain('href="/goals/g1"');
  });

  it('a chip keeps only its category', () => {
    expect(filterFeed(rows, 'decision').map((r) => r.id)).toEqual(['f2']);
    expect(filterFeed(rows, 'budget').map((r) => r.id)).toEqual(['f5']);
    expect(filterFeed(rows, 'all').map((r) => r.id)).toEqual(['f5', 'f4', 'f3', 'f2', 'f1']);
    const landing = html(createElement(MissionFeed, { rows, initial: 'landing' }));
    expect(landing).toContain('Done: git_push main.');
    expect(landing).not.toContain('Blocked: x.');
  });
});
