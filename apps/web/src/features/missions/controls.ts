// The web's control for every charter key and every CLI verb (plan missions Task 1.9, the parity
// rule: anything the CLI or a config file can set is visible and controllable in the web).
// `missions-parity.test.ts` checks these tables against `MISSION_CHARTER_FIELD_KEYS`,
// `MISSIONS_SETTINGS_FIELD_KEYS` and `MISSION_CLI_VERBS`, and that each id is rendered.

export type ControlKind = 'text' | 'number' | 'level' | 'mode' | 'json';

export interface CharterControl {
  key: string;
  label: string;
  help: string;
  kind: ControlKind;
}

const c = (key: string, label: string, kind: ControlKind, help: string): CharterControl => ({
  key,
  label,
  kind,
  help,
});

/** One row per `MISSION_CHARTER_FIELD_KEYS` entry, in the order the editor shows them. */
export const CHARTER_CONTROLS: readonly CharterControl[] = [
  c(
    'id',
    'Id',
    'text',
    'Lowercase letters, digits, - and _. It names the folder; it cannot change.',
  ),
  c('title', 'Title', 'text', 'What you call this mission.'),
  c('personality', 'Personality', 'text', 'The personality that works on it.'),
  c('outcome', 'Outcome', 'text', 'What done looks like, in a sentence.'),
  c('north_star.metric', 'North star metric', 'text', 'The number the mission is moving.'),
  c('north_star.target', 'North star target', 'number', 'The value that counts as arrived.'),
  c('level', 'What it may do', 'level', 'The most it may do without asking you.'),
  c('mode', 'Who decides', 'mode', 'Whether it asks you or decides on its own.'),
  c('workspace.provider', 'Sandbox provider', 'text', 'Empty uses the machine default.'),
  c(
    'workspace.coding_agent',
    'Coding agent',
    'text',
    'The agent that writes code. Default: claude.',
  ),
  c(
    'workspace.folder',
    'Workspace folder',
    'text',
    'A new or empty folder on this machine that the box works in, live. Empty keeps the code sealed in the box.',
  ),
  c(
    'workspace.network',
    'Box network',
    'text',
    'open (the default) lets the box reach the internet so npm and pip installs work, including the cloud metadata address; none cuts it off. Only you can change none to open, and you confirm it. A change takes effect when the box next starts (a running box keeps its network until it stops). An egress ceiling or a personality network policy that blocks everything keeps the box closed.',
  ),
  c('versions', 'Versions', 'json', 'A list of { id, done_when }. At least one.'),
  c('initiatives', 'Initiatives', 'json', 'Initiative ids this mission takes over, as a list.'),
  c('grant.github', 'Grant: GitHub', 'json', 'Repositories and what it may do in them.'),
  c('grant.git', 'Grant: git', 'json', 'Git remotes it may push to.'),
  c('grant.deploy', 'Grant: deploy', 'json', 'Where it may deploy, as a list.'),
  c('grant.services', 'Grant: services', 'json', 'Outside services it may use.'),
  c('grant.spend', 'Grant: spend', 'json', 'Its spending caps.'),
  c(
    'grant.hardline_allowed',
    'Grant: hardline classes',
    'json',
    'Irreversible classes you allow, by name.',
  ),
  c('grant.network', 'Grant: network', 'json', 'Hosts it may reach, as { allow: [...] }.'),
  c('cadence.report', 'Report at', 'text', 'HH:MM, or on_change.'),
  c('cadence.milestone', 'Milestone cadence', 'text', 'How often it reports a milestone.'),
  c('cadence.retro', 'Retro cadence', 'text', 'How often it looks back.'),
  c('cadence.timezone', 'Timezone', 'text', 'An IANA zone, like Europe/Berlin.'),
  c('triggers', 'Triggers', 'json', 'Events that wake it, as a list.'),
  c(
    'canary.health_url',
    'Health check URL',
    'text',
    'After a deploy it checks this address and rolls back if it fails. It must be a host you allowed.',
  ),
  c(
    'canary.window_seconds',
    'Watch a deploy for (seconds)',
    'number',
    'How long it watches a new deploy, 1 to 3600.',
  ),
  c(
    'canary.interval_seconds',
    'Check every (seconds)',
    'number',
    'Gap between health checks, 1 to 300. Default: 10.',
  ),
  c(
    'self_schedule.max_pending',
    'Self-scheduled wake-ups',
    'number',
    'How many it may have waiting, 1 to 20.',
  ),
  c('stop.ends_on', 'Ends on', 'text', 'YYYY-MM-DD. Required.'),
  c(
    'stop.plateau_days',
    'Stop after flat days',
    'number',
    'Stop when the metric has not moved for this many days.',
  ),
  c(
    'breaker.failed_deploys_24h',
    'Pause after failed deploys',
    'number',
    'Failed deploys in 24 hours that pause it.',
  ),
  c('breaker.reverts_24h', 'Pause after reverts', 'number', 'Reverts in 24 hours that pause it.'),
  c('delivery.owner_channel', 'Report to', 'text', 'local, or platform:chatId'),
];

/** The control id each CLI verb has on the web (`data-mission-verb`), and where it lives. */
export const VERB_CONTROLS: Readonly<Record<string, { id: string; where: string }>> = {
  list: { id: 'list', where: 'Missions page' },
  show: { id: 'show', where: 'Mission page, head' },
  watch: { id: 'watch', where: 'Mission page, Now line, Work rows and Feed (live)' },
  activate: { id: 'activate', where: 'Mission page, head (a draft)' },
  pause: { id: 'pause', where: 'Mission page, head' },
  resume: { id: 'resume', where: 'Mission page, head' },
  stop: { id: 'stop', where: 'Mission page, head' },
  trace: { id: 'trace', where: 'Mission page, Timeline tab' },
  export: { id: 'export', where: 'Mission page, head' },
  idea: { id: 'idea', where: 'Mission page, Ideas tab (Adopt, Reject)' },
  settings: { id: 'settings', where: 'Settings, Automation, Missions' },
  preflight: { id: 'preflight', where: 'Charter editor, Check setup' },
  save: { id: 'save', where: 'Charter editor, Save charter' },
  questions: { id: 'questions', where: 'Mission page, Questions panel (while one is open)' },
  answer: { id: 'answer', where: 'Mission page, Questions panel, option buttons and Skip' },
  undo: { id: 'undo', where: 'Mission page, Actions tab (an Undo on each reversible action)' },
  redo: { id: 'redo', where: 'Mission page, Actions tab (a Redo on an undone push or merge)' },
  promote: { id: 'promote', where: 'Mission page, head (while the level is below the charter)' },
  demote: { id: 'demote', where: 'Mission page, head (while the level is above 0)' },
  event: {
    id: 'event',
    where: 'Mission page, Recent wakes (read-only: the post-receive hook reports the event)',
  },
  'resume-class': {
    id: 'resume-class',
    where: 'Mission page, next to the status line (a Resume for each class the breaker paused)',
  },
};
