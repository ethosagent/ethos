import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  MISSION_CHARTER_FIELD_KEYS,
  MISSION_CLI_VERBS,
  MISSIONS_SETTINGS_FIELD_KEYS,
} from '@ethosagent/web-contracts';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { App as AntApp } from 'antd';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { describe, expect, it } from 'vitest';
import { CharterEditor } from '../../components/missions/CharterEditor';
import { missionsKeys } from '../../features/missions/api/keys';
import { NEW_CHARTER_DRAFT } from '../../features/missions/charter-form';
import { CHARTER_CONTROLS, VERB_CONTROLS } from '../../features/missions/controls';
import { primaryAction } from '../../features/missions/primary-action';
import { MissionDetail } from '../MissionDetail';
import { Missions } from '../Missions';
import { MISSIONS_SETTINGS_ENTRIES } from '../settings/lib/settings-index-missions';
import { MissionsSection } from '../settings/panes/automation-missions';

const HERE = dirname(fileURLToPath(import.meta.url));

// The parity rule (plan missions Task 1.9): every charter key, every constitution `missions` key and
// every CLI verb has a control on the web. Static markup, like `initiatives-section.test.ts`.

const LEVELS = [
  { level: 0, label: 'Plans only', means: 'Nothing is shipped.' },
  { level: 1, label: 'Opens pull requests', means: 'You merge.' },
];
const MODES = [
  { mode: 'standard', label: 'Asks you', means: 'It asks before it acts.' },
  { mode: 'yolo', label: 'Decides without asking', means: 'It acts on its own.' },
];
const SUMMARY = {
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
  ideasProposed: 2,
  status: {
    sentence: 'PM is planning Grow signups. Nothing is shipped.',
    verb: 'Review ideas',
  },
};
const RUNS_ON_LINE =
  'Model: claude-opus-4 (from PM) · Sandbox: none · Coding agent: claude · Judge: none — rubric items go to you';

function seeded(): QueryClient {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(missionsKeys.list(), { enabled: true, missions: [SUMMARY] });
  qc.setQueryData(missionsKeys.settings(), {
    settings: { enabled: true, maxLevel: 1 },
    sha256: 'settingsha',
    levels: LEVELS,
    modes: MODES,
  });
  qc.setQueryData(missionsKeys.detail('m1'), {
    mission: SUMMARY,
    charterYaml: '{}',
    charter: { id: 'm1' },
    charterSha256: 'abc',
    charterFileSha256: 'filesha',
    runsOn: {
      model: null,
      sandbox: { provider: null, source: 'none' },
      codingAgent: { name: 'claude', source: 'machine default' },
      judge: null,
      line: RUNS_ON_LINE,
    },
    ideas: [
      {
        id: 'i1',
        title: 'Shorter signup form',
        bodyMd: '',
        kind: 'code',
        state: 'proposed',
        sourceKind: 'brief',
        rank: 1,
        versionId: null,
      },
    ],
    reports: [
      {
        id: 'r1',
        kind: 'daily',
        state: 'sent',
        bodyMd: 'Shipped the shorter form.',
        sentAt: '2026-12-06T08:00:00.000Z',
        ownerChannel: 'local',
        deliveryRef: 'local',
        attempts: 1,
      },
    ],
    actions: [
      {
        id: 'a1',
        class: 'pr_open',
        target: 'o/r#1',
        state: 'done',
        parentActionId: null,
        undoable: true,
        createdAt: '2026-12-06T09:00:00.000Z',
      },
      {
        id: 'a2',
        class: 'git_push',
        target: 'git:/srv/repos/app.git',
        state: 'undone',
        parentActionId: null,
        undoable: false,
        redoable: true,
        branch: 'mission/g_1',
        sha: 'a'.repeat(40),
        createdAt: '2026-12-06T08:00:00.000Z',
      },
    ],
    charterLevel: 0,
  });
  qc.setQueryData(missionsKeys.timeline('m1'), { events: [] });
  return qc;
}

function render(qc: QueryClient, node: ReturnType<typeof createElement>): string {
  return renderToStaticMarkup(
    createElement(QueryClientProvider, { client: qc }, createElement(AntApp, null, node)),
  );
}

const missionsPage = (qc = seeded()) =>
  render(qc, createElement(MemoryRouter, null, createElement(Missions)));
const detailPage = (qc = seeded(), entry = '/missions/m1') =>
  render(
    qc,
    createElement(
      MemoryRouter,
      { initialEntries: [entry] },
      createElement(
        Routes,
        null,
        createElement(Route, { path: '/missions/:id', element: createElement(MissionDetail) }),
      ),
    ),
  );
/** The same mission, paused: the page offers Resume instead of Pause. */
function pausedDetailPage(): string {
  const qc = seeded();
  const detail = qc.getQueryData<{ mission: typeof SUMMARY }>(missionsKeys.detail('m1'));
  qc.setQueryData(missionsKeys.detail('m1'), {
    ...detail,
    mission: {
      ...SUMMARY,
      state: 'paused',
      pausedReason: 'holiday',
      status: { sentence: 'Paused by you: holiday.', verb: 'Resume' },
    },
  });
  return detailPage(qc);
}
/** The same mission as a draft: the page offers Activate. */
function draftDetailPage(): string {
  const qc = seeded();
  const detail = qc.getQueryData<{ mission: typeof SUMMARY }>(missionsKeys.detail('m1'));
  qc.setQueryData(missionsKeys.detail('m1'), {
    ...detail,
    mission: {
      ...SUMMARY,
      state: 'draft',
      status: { sentence: 'Grow signups is a draft. PM has not started.', verb: 'Start' },
    },
  });
  return detailPage(qc);
}
/** The same mission with one open question: the Questions panel and its answer buttons show. */
function questionDetailPage(): string {
  const qc = seeded();
  qc.setQueryData(missionsKeys.questions('m1'), {
    questions: [
      {
        id: 'q1',
        text: 'May I run terminal?',
        options: ['Allow once', 'Do not allow'],
        at: '2026-12-07T00:00:00.000Z',
      },
    ],
    fyis: [],
  });
  return detailPage(qc);
}
/** The same mission with two wakes: "Recent wakes" shows why each fired or was refused. */
function wakesDetailPage(): string {
  const qc = seeded();
  qc.setQueryData(missionsKeys.questions('m1'), {
    questions: [],
    fyis: [],
    wakes: [
      {
        id: 'w1',
        state: 'fired',
        source: 'event',
        reason: 'git ci_failed abc',
        eventRef: 'git:ci_failed:abc',
        at: '2026-12-07T00:00:00.000Z',
      },
      {
        id: 'w2',
        state: 'refused',
        source: 'event',
        reason: 'webhook gh: push',
        eventRef: 'd-2',
        refusal: 'no_global_ceiling',
        at: '2026-12-07T00:01:00.000Z',
      },
    ],
  });
  return detailPage(qc);
}
/** The Actions tab (`?tab=actions`) with one reversible action: Undo shows. */
const actionsDetailPage = () => detailPage(seeded(), '/missions/m1?tab=actions');
/** The mission at level 1 under a level 1 charter: Demote shows. */
function demotableDetailPage(): string {
  const qc = seeded();
  const detail = qc.getQueryData<{ mission: typeof SUMMARY }>(missionsKeys.detail('m1'));
  qc.setQueryData(missionsKeys.detail('m1'), {
    ...detail,
    mission: { ...SUMMARY, level: 1 },
    charterLevel: 1,
  });
  return detailPage(qc);
}
/** Demoted below its level 1 charter: Promote shows (Demote does not, at 0). */
function promotableDetailPage(): string {
  const qc = seeded();
  const detail = qc.getQueryData<{ mission: typeof SUMMARY }>(missionsKeys.detail('m1'));
  qc.setQueryData(missionsKeys.detail('m1'), { ...detail, charterLevel: 1 });
  return detailPage(qc);
}
/** An active mission whose deploys the circuit breaker paused: Resume shows beside the status line. */
function breakerPausedPage(): string {
  const qc = seeded();
  const detail = qc.getQueryData<{ mission: typeof SUMMARY }>(missionsKeys.detail('m1'));
  qc.setQueryData(missionsKeys.detail('m1'), {
    ...detail,
    mission: {
      ...SUMMARY,
      status: {
        sentence: 'Deploying is paused after 2 failures. Everything else continues.',
        verb: 'Undo last',
        pausedClasses: [{ class: 'deploy', label: 'Deploying', failures: 2 }],
      },
    },
  });
  return detailPage(qc);
}
/** Paused by the engine because the charter file was edited by hand. */
function changedOutsidePage(): string {
  const qc = seeded();
  const detail = qc.getQueryData<{ mission: typeof SUMMARY }>(missionsKeys.detail('m1'));
  qc.setQueryData(missionsKeys.detail('m1'), {
    ...detail,
    mission: {
      ...SUMMARY,
      state: 'paused',
      pausedReason: 'the charter file changed outside Ethos',
      pausedReasonCode: 'charter_changed_outside_service',
      status: { sentence: 'Paused: the mission was edited outside Ethos.', verb: 'Review' },
    },
  });
  return detailPage(qc);
}
const editor = () =>
  render(
    seeded(),
    createElement(CharterEditor, {
      initial: NEW_CHARTER_DRAFT,
      choices: { levels: LEVELS, modes: MODES },
    }),
  );
const settingsPane = () => render(seeded(), createElement(MissionsSection));

describe('missions parity: charter keys', () => {
  it('the control table is exactly the contract key list', () => {
    expect(CHARTER_CONTROLS.map((c) => c.key).sort()).toEqual(
      [...MISSION_CHARTER_FIELD_KEYS].sort(),
    );
  });

  it('the editor renders a control for every charter key', () => {
    const html = editor();
    for (const key of MISSION_CHARTER_FIELD_KEYS) {
      expect(html, `no control for charter key ${key}`).toContain(`data-mission-key="${key}"`);
    }
  });
});

describe('missions parity: constitution missions keys', () => {
  it('Settings renders a control for every key, and the index has one row per key', () => {
    const html = settingsPane();
    expect(html).toContain('id="missions"');
    for (const key of MISSIONS_SETTINGS_FIELD_KEYS) {
      expect(html, `no Settings control for missions key ${key}`).toContain(
        `data-mission-settings-key="${key}"`,
      );
    }
    expect(MISSIONS_SETTINGS_ENTRIES.map((e) => e.key?.split('.').pop()).sort()).toEqual(
      [...MISSIONS_SETTINGS_FIELD_KEYS].sort(),
    );
  });
});

describe('missions parity: CLI verbs', () => {
  it('the verb table is exactly the CLI verbs', () => {
    expect(Object.keys(VERB_CONTROLS).sort()).toEqual([...MISSION_CLI_VERBS].sort());
  });

  it('every verb has a rendered control', () => {
    const html = [
      missionsPage(),
      detailPage(),
      draftDetailPage(),
      pausedDetailPage(),
      questionDetailPage(),
      wakesDetailPage(),
      actionsDetailPage(),
      demotableDetailPage(),
      promotableDetailPage(),
      breakerPausedPage(),
      editor(),
      settingsPane(),
    ].join('\n');
    for (const verb of MISSION_CLI_VERBS) {
      expect(html, `no web control for verb ${verb}`).toContain(`data-mission-verb="${verb}"`);
    }
  });

  it('undo, promote and demote show only where they can apply', () => {
    expect(actionsDetailPage()).toContain('data-action-undo="a1"');
    expect(actionsDetailPage()).toContain('data-action-redo="a2"');
    expect(actionsDetailPage()).not.toContain('data-action-redo="a1"');
    expect(detailPage()).not.toContain('data-mission-verb="undo"');
    expect(detailPage()).not.toContain('data-mission-verb="redo"');
    expect(demotableDetailPage()).toContain('data-mission-verb="demote"');
    expect(demotableDetailPage()).not.toContain('data-mission-verb="promote"');
    expect(promotableDetailPage()).toContain('data-mission-verb="promote"');
    expect(promotableDetailPage()).not.toContain('data-mission-verb="demote"');
    expect(detailPage()).not.toContain('data-mission-verb="promote"');
  });

  it('a wake shows why it fired, and a plain mission shows no wakes list', () => {
    const html = wakesDetailPage();
    expect(html).toContain('data-wake-id="w1"');
    expect(html).toContain('git ci_failed abc');
    expect(html).toContain('Refused (no_global_ceiling)');
    expect(html).not.toContain('over budget');
    expect(detailPage()).not.toContain('data-mission-verb="event"');
  });

  it('resume-class shows only for a class the breaker paused, with its label', () => {
    const html = breakerPausedPage();
    expect(html).toContain('data-mission-verb="resume-class"');
    expect(html).toContain('data-mission-paused-class="deploy"');
    expect(html).toContain('Resume deploying');
    expect(detailPage()).not.toContain('data-mission-verb="resume-class"');
  });

  it('pause shows for an active mission and resume for a paused one', () => {
    const active = detailPage();
    expect(active).toContain('data-mission-verb="pause"');
    expect(active).not.toContain('data-mission-verb="resume"');
    const paused = pausedDetailPage();
    expect(paused).toContain('data-mission-verb="resume"');
    expect(paused).not.toContain('data-mission-verb="pause"');
    expect(paused).toContain('Paused: holiday');
  });
});

describe('missions detail: activate and the pause reason', () => {
  it('a draft offers Activate, an active mission does not', () => {
    const draft = draftDetailPage();
    expect(draft).toContain('data-mission-verb="activate"');
    expect(draft).toContain('mission-primary');
    expect(draft).not.toContain('data-mission-verb="pause"');
    expect(detailPage()).not.toContain('data-mission-verb="activate"');
  });

  it('shows the pause code with the human reason', () => {
    const html = changedOutsidePage();
    expect(html).toContain('Paused: the charter file changed outside Ethos');
    expect(html).toContain('(charter_changed_outside_service)');
    expect(html).toContain('data-mission-paused-code="charter_changed_outside_service"');
  });
});

describe('missions pages', () => {
  it('the list is rows with the server sentence, and the detail the server words, never L0', () => {
    const html = missionsPage();
    expect(html).toContain('data-mission-id="m1"');
    expect(html).toContain('PM is planning Grow signups. Nothing is shipped.');
    expect(detailPage()).toContain('Plans only');
    expect(html).toContain('2 ideas waiting for you');
    expect(html).not.toMatch(/\bL[0-4]\b/);
    expect(html).not.toContain('data-mission-off');
  });

  it('says Missions are off when the kill switch is off', () => {
    const qc = seeded();
    qc.setQueryData(missionsKeys.list(), { enabled: false, missions: [] });
    const html = missionsPage(qc);
    expect(html).toContain('Missions are off.');
    expect(html).toContain('No missions yet.');
  });

  it('Review ideas lands on the Ideas tab, where each proposed idea has Adopt and Reject', () => {
    const html = detailPage();
    expect(html).toContain('data-mission-panel="ideas"');
    expect(html).toContain('data-idea-decision="adopt"');
    expect(html).toContain('data-idea-decision="reject"');
    expect(primaryAction('Review ideas', 'pm')).toEqual({ kind: 'tab', tab: 'ideas' });
  });

  it('a failed idea shows Retry, and a proposed one does not', () => {
    const qc = seeded();
    qc.setQueryData(missionsKeys.detail('m1'), (old: { ideas: unknown[] } | undefined) =>
      old === undefined
        ? old
        : {
            ...old,
            ideas: [
              ...old.ideas,
              {
                id: 'i2',
                title: 'Welcome email',
                bodyMd: '',
                kind: 'code',
                state: 'failed',
                sourceKind: 'plan',
                rank: 2,
                versionId: 'v0',
              },
            ],
          },
    );
    const html = detailPage(qc);
    const at = html.indexOf('data-idea-id="i2"');
    const failedRow = html.slice(at);
    expect(failedRow).toMatch(/data-idea-decision="retry"[^>]*>Retry</);
    const proposedRow = html.slice(html.indexOf('data-idea-id="i1"'), at);
    expect(proposedRow).not.toContain('data-idea-decision="retry"');
    expect(failedRow).not.toContain('data-idea-decision="adopt"');
  });

  it('the Reports tab exists and export carries the reports', () => {
    expect(detailPage()).toContain('data-mission-tab="reports"');
    expect(readFileSync(join(HERE, '..', 'MissionDetail.tsx'), 'utf8')).toContain(
      '{ mission, charterYaml, ideas, reports, events }',
    );
  });

  it('a git grant shows where the code lands on the Runs on line, as the CLI prints it', () => {
    const qc = seeded();
    const detail = qc.getQueryData<{ runsOn: object }>(missionsKeys.detail('m1'));
    const codeLine = `${RUNS_ON_LINE} · Code: /srv/git/app.git (clone it to see the code)`;
    qc.setQueryData(missionsKeys.detail('m1'), {
      ...detail,
      runsOn: { ...detail?.runsOn, codeAt: '/srv/git/app.git', line: codeLine },
    });
    expect(detailPage(qc)).toContain('Code: /srv/git/app.git (clone it to see the code)');
    expect(detailPage()).not.toContain('Code: ');
  });

  it('the detail shows the Runs on line, the ideas tab and the three tabs', () => {
    const html = detailPage();
    expect(html).toContain(`Runs on: ${RUNS_ON_LINE}`);
    expect(html).toContain('data-idea-id="i1"');
    for (const tab of ['ideas', 'timeline', 'charter']) {
      expect(html).toContain(`data-mission-tab="${tab}"`);
    }
  });
});
