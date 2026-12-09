import { type EthosConfig, ethosDir } from '@ethosagent/config';
import {
  AGENT_SHELL_ENV_VAR,
  CONSTITUTION_MISSIONS_KEYS,
  EthosError,
  type Mission,
  type MissionReport,
  type Storage,
  TOOL_PROCESS_ENV_VAR,
} from '@ethosagent/types';
import {
  createInitiativeSavedProbe,
  createMissionEnvironment,
  createStandaloneMissions,
  LEVEL_LABELS,
  type MissionChange,
  type MissionEnvironment,
  type MissionsRuntime,
  MODE_LABELS,
  missionErrorOf,
  missionStatusOf,
  readMissionCharterFile,
  readMissionsSettings,
  readMissionsSettingsSha256,
  resolveMissionRuntime,
  runMissionPreflight,
  saveMissionsSettings,
} from '@ethosagent/wiring';
import { splitJson, writeStdout } from '../json-output';
import { getSecretsResolver, getStorage, loadPersonalityRegistry } from '../wiring';
import { runEventVerb } from './missions-event';
import { renderPreflight } from './missions-preflight';
import { fyiLines, parseAnswerOption, questionLines } from './missions-questions';
import { runSaveVerb } from './missions-save';
import { runResumeClass, runUndoVerb } from './missions-undo';
import { itemRowLines, runWatchVerb, type WatchDeps } from './missions-watch';

// ethos missions list | show <id> | watch <id> [--once] (missions-watch.ts) | activate <id> --sha <sha> | pause <id> [--reason <text>]
//               | resume <id> | stop <id> [--reason <text>] | trace <id> [--limit <n>] | export <id>
//               | idea <id> <itemId> (adopt | reject | retry) [--reason <text>]
//               | settings [set <key> <value> | unset <key>] | preflight <charter.yaml|id>
//
// The P1 verbs (plan missions Task 1.9). Every verb is the same operation the web page runs
// (`apps/web-api/src/services/missions.service.ts`): reads go through `MissionsRuntime.open()`
// (a read-only projection), writes through `MissionsRuntime.transition` / `save`, which take
// `missions.write.lock`. A write is made as actor `cli`, set HERE and nowhere else on this surface:
// there is no flag or argument that names an actor. A held lock is `DB_BUSY` (retryable).
// `preflight` saves nothing and ticks nothing, and exits 1 when any check fails.
// `questions <id>` lists the open questions (full text) and recent FYIs; `answer <id> <questionId>
// <option|skip|undo>` answers one as actor `cli` and is refused from an agent shell (`agentShellGuard`).
// `undo <id> <actionId>`, `redo <id> <actionId>`, `promote <id>` and `demote <id>` live in missions-undo.ts and are refused from an
// agent shell too (`missions-cli-undo.test.ts`); so is `resume-class <id> <class>`
// (`missions-cli-resume-class.test.ts`).
// Agent shell guard: `answer`, `activate`, `resume`, `idea ... adopt`, `... reject` and `... retry` (all
// three decisions are the owner's) and a `settings` change that widens refuse with
// FORBIDDEN `owner_terminal_required` when `ETHOS_AGENT_SHELL=1` is in the environment
// (`agentShellGuard`; `missions-cli.test.ts` "agent shell"), or when `ETHOS_TOOL_PROCESS=1` is.
// `tools-terminal` sets both on every command it runs (`extensions/tools-terminal/src/index.ts`,
// `tools-terminal.test.ts`); `tools-process` (`spawn.ts`, `spawn.test.ts`) and `tools-code`
// (`index.ts`, `run-code.test.ts`) set both too. There is no
// CLI charter save in this file; one added here must call `agentShellGuard` first.
// LIMITATION: a tripwire, not a boundary. A shell that runs `env -u ETHOS_AGENT_SHELL ethos missions
// activate ...` bypasses it, and so does a process the sandbox does not start through
// `tools-terminal`; the sandbox is the real boundary. `ethos initiatives` has the same gap.
// `save <charter.yaml> [--confirm-widen]` lives in missions-save.ts: actor `cli`, refused from an agent shell
// (`missions-cli-save.test.ts`).
// `pause`, `stop` and a narrowing `settings` change stay allowed from an agent shell.
// Pinned by `__tests__/missions-cli.test.ts`.

const USAGE =
  'Usage: ethos missions (list | show <id> | watch <id> [--once] | activate <id> --sha <sha> | pause <id> [--reason <text>] | resume <id> | stop <id> [--reason <text>] | questions <id> | answer <id> <questionId> <option|skip|undo> | undo <id> <actionId> | redo <id> <actionId> | promote <id> | demote <id> | resume-class <id> <class> | event <id> ci_failed <sha> | trace <id> [--limit <n>] | export <id> | idea <id> <itemId> (adopt | reject | retry) [--reason <text>] | settings [set <key> <value> | unset <key>] | preflight <charter.yaml|id> | save <charter.yaml> [--confirm-widen]) [--json]';

const invalid = (cause: string, action = USAGE): EthosError =>
  new EthosError({ code: 'INVALID_INPUT', cause, action });

const notFound = (id: string): EthosError =>
  new EthosError({
    code: 'NOT_FOUND',
    cause: `mission "${id}" does not exist`,
    action: 'Check the id with "ethos missions list".',
  });

export interface MissionsCommandDeps {
  missions: Pick<
    MissionsRuntime,
    | 'open'
    | 'transition'
    | 'decideIdea'
    | 'openQuestions'
    | 'recentFyis'
    | 'answerQuestion'
    | 'save'
    | 'undoAction'
    | 'redoAction'
    | 'resumeClass'
    | 'enqueueWake'
  > &
    Partial<Pick<MissionsRuntime, 'exportExtras' | 'liveOf'>>;
  /** Where `watch` prints while it runs, and what ends it (missions-watch.ts). */
  watch?: Pick<WatchDeps, 'print' | 'signal' | 'sleep' | 'pollMs'>;
  storage: Storage;
  dataDir: string;
  env: MissionEnvironment;
  /** The process environment the agent shell guard reads; the entry passes `process.env`. Default: none set. */
  shellEnv?: Readonly<Record<string, string | undefined>>;
}

/** What `trace` prints when `--limit` is absent: the newest 200 events, oldest first. */
export const DEFAULT_TRACE_LIMIT = 200;

/** The env var that marks this process as started from an agent's shell, or null. */
function agentShellMarker(deps: Pick<MissionsCommandDeps, 'shellEnv'>): string | null {
  if (deps.shellEnv?.[AGENT_SHELL_ENV_VAR] === '1') return AGENT_SHELL_ENV_VAR;
  if (deps.shellEnv?.[TOOL_PROCESS_ENV_VAR] === '1') return TOOL_PROCESS_ENV_VAR;
  return null;
}

/**
 * Refuses an owner-only write when the process was started from an agent's shell
 * (`ETHOS_AGENT_SHELL=1`, set by `tools-terminal`, `tools-process` `spawnDetached` and
 * `tools-code` `run_tests`/`run_lint`; or the older `ETHOS_TOOL_PROCESS=1` marker). The error code is `owner_terminal_required`.
 */
export function agentShellGuard(deps: Pick<MissionsCommandDeps, 'shellEnv'>, what: string): void {
  const marker = agentShellMarker(deps);
  if (marker === null) return;
  throw new EthosError({
    code: 'FORBIDDEN',
    cause: `owner_terminal_required: ${what} is for the owner, and this command was started from an agent's shell (${marker}=1)`,
    action: 'Run it yourself in your own terminal, or use the web admin session.',
    details: { reason: 'owner_terminal_required' },
  });
}

/** True when `next` lets missions do more than `current`: switch on, allow yolo, raise or drop a ceiling. */
export function settingsWiden(
  current: Record<string, unknown>,
  next: Record<string, unknown>,
): boolean {
  for (const key of BOOLEAN_KEYS) if (next[key] === true && current[key] !== true) return true;
  for (const key of ['maxUsdPerDay', 'maxConcurrent', 'maxLevel']) {
    const was = current[key];
    const now = next[key];
    if (typeof was !== 'number') continue; // no ceiling before: any value is the same or narrower
    if (typeof now !== 'number' || now > was) return true;
  }
  return false;
}

export interface MissionsOutput {
  lines: string[];
  data: Record<string, unknown>;
  /** Printed as is, without a trailing newline added (`export`). */
  raw?: string;
  /** Process exit code when not 0 (`preflight` with a failed check). */
  exitCode?: number;
}

const MISSION_COLUMNS = (m: Mission, sentence: string): string =>
  `${m.id}  ${m.personalityId}  ${m.state}  ${m.title}  ${sentence}`;

/** The same sentence and verb the web shows (`missionStatusOf`, `renderMissionStatus`). */
async function statusOf(
  deps: MissionsCommandDeps,
  view: Parameters<typeof missionStatusOf>[1],
  m: Mission,
) {
  const enabled = (await readMissionsSettings(deps.storage, deps.dataDir)).enabled === true;
  const personalityName = deps.env.runtime.personality(m.personalityId)?.name ?? null;
  return missionStatusOf(m, view, { personalityName, enabled });
}

const positional = (rest: readonly string[]): string | undefined => {
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i] as string;
    if (a === '--reason' || a === '--sha' || a === '--limit') {
      i++;
      continue;
    }
    if (!a.startsWith('-')) return a;
  }
  return undefined;
};

/** Every argument that is not a flag or a flag's value, in order. */
function positionals(rest: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i] as string;
    if (a === '--reason' || a === '--sha' || a === '--limit') {
      i++;
      continue;
    }
    if (!a.startsWith('-')) out.push(a);
  }
  return out;
}

/** The newest report that has a body, in any state and on any channel. */
function newestReportWithBody(
  reports: readonly MissionReport[],
): (MissionReport & { bodyMd: string }) | null {
  let best: (MissionReport & { bodyMd: string }) | null = null;
  for (const r of reports) {
    if (!r.bodyMd) continue;
    if (
      best === null ||
      r.createdAt > best.createdAt ||
      (r.createdAt === best.createdAt && r.id > best.id)
    ) {
      best = { ...r, bodyMd: r.bodyMd };
    }
  }
  return best;
}

/** The Personality / Allowed / Decides lines `show` prints and `activate` without `--sha` repeats. */
function levelModeLines(m: Pick<Mission, 'personalityId' | 'level' | 'mode'>): string[] {
  return [
    `Personality: ${m.personalityId}`,
    `Allowed: ${LEVEL_LABELS[m.level].label}. ${LEVEL_LABELS[m.level].means}`,
    `Decides: ${MODE_LABELS[m.mode].label}. ${MODE_LABELS[m.mode].means}`,
  ];
}

function optionOf(rest: readonly string[], flag: string, what = 'a value'): string | undefined {
  const at = rest.indexOf(flag);
  if (at === -1) return undefined;
  const text = rest[at + 1];
  if (text === undefined || text.startsWith('--')) throw invalid(`${flag} needs ${what}`);
  return text;
}

const reasonOf = (rest: readonly string[]): string | undefined =>
  optionOf(rest, '--reason', 'a text');

/** The typed error a write refusal becomes. A busy lock is retryable. */
function refusal(err: unknown): never {
  if (err instanceof EthosError) throw err;
  const coded = missionErrorOf(err);
  if (coded?.code === 'mission_not_found' || coded?.code === 'backlog_item_not_found') {
    throw new EthosError({
      code: 'NOT_FOUND',
      cause: coded.message || 'mission or idea does not exist',
      action: 'Check the ids with "ethos missions list" and "ethos missions show <id>".',
    });
  }
  if (coded?.code === 'owner_required') {
    throw new EthosError({
      code: 'FORBIDDEN',
      cause: coded.message,
      action: 'Run this from the terminal or the web admin session.',
    });
  }
  if (coded !== null) {
    throw new EthosError({
      code: 'INVALID_INPUT',
      cause: `${coded.code}: ${coded.message}`,
      action: 'Nothing was changed. Check the state with "ethos missions show <id>".',
    });
  }
  throw err;
}

const busy = (): EthosError =>
  new EthosError({
    code: 'DB_BUSY',
    cause: 'another Ethos process is writing missions (a tick, a save or a state change)',
    action: 'Wait a few seconds and run the command again.',
  });

async function change(
  deps: MissionsCommandDeps,
  id: string,
  change: MissionChange,
  verb: 'paused' | 'resumed' | 'stopped' | 'started',
): Promise<MissionsOutput> {
  const { view } = await deps.missions.open();
  if (view.getMission(id) === null) throw notFound(id);
  let moved: Mission | null;
  try {
    // A pause, stop or narrowing from an agent's shell is allowed but marked in the event
    // (`agent_shell: true`) so the trail shows it was not typed by the owner; pinned by
    // `missions-cli.test.ts` "agent shell".
    moved = await deps.missions.transition(
      id,
      change,
      'cli',
      agentShellMarker(deps) === null ? undefined : { agent_shell: true },
    );
  } catch (err) {
    return refusal(err);
  }
  if (moved === null) throw busy();
  return {
    lines: [`${moved.id}: ${verb}`],
    data: { mission: missionWire(moved) },
  };
}

/** What `--json` and the web `missions.get` call a mission. */
function missionWire(m: Mission) {
  return {
    id: m.id,
    personalityId: m.personalityId,
    title: m.title,
    state: m.state,
    level: m.level,
    mode: m.mode,
    pausedReason: m.pausedReason,
    pausedReasonCode: m.pausedReasonCode,
    stopReason: m.stopReason,
    stopReasonCode: m.stopReasonCode,
    charterSha256: m.charterSha256,
    updatedAt: m.updatedAt,
  };
}

const SETTING_KEYS: readonly string[] = CONSTITUTION_MISSIONS_KEYS;
const BOOLEAN_KEYS: readonly string[] = ['enabled', 'allowYolo'];

function settingValue(key: string, raw: string): boolean | number {
  if (BOOLEAN_KEYS.includes(key)) {
    if (raw === 'true') return true;
    if (raw === 'false') return false;
    throw invalid(`${key} is true or false, not "${raw}"`);
  }
  const n = Number(raw);
  if (raw.trim() === '' || !Number.isFinite(n)) throw invalid(`${key} is a number, not "${raw}"`);
  return n;
}

function renderSettings(settings: Record<string, unknown>): string[] {
  return SETTING_KEYS.map(
    (k) => `${k}: ${settings[k] === undefined ? '(not set)' : String(settings[k])}`,
  );
}

export async function runMissionsCommand(
  args: readonly string[],
  deps: MissionsCommandDeps,
): Promise<MissionsOutput> {
  const [verb, ...rest] = args;
  if (verb === undefined) throw invalid('missing subcommand');
  const id = positional(rest);
  const needId = (): string => {
    if (id === undefined) throw invalid(`${verb} needs a mission id`);
    return id;
  };

  switch (verb) {
    case 'list': {
      const { view } = await deps.missions.open();
      const rows = view.listMissions();
      const statuses = await Promise.all(rows.map((m) => statusOf(deps, view, m)));
      return {
        lines: rows.length
          ? [
              'id  personality  state  title  status',
              ...rows.map((m, i) => MISSION_COLUMNS(m, statuses[i]?.sentence ?? '')),
            ]
          : ['No missions.'],
        data: { missions: rows.map((m, i) => ({ ...missionWire(m), status: statuses[i] })) },
      };
    }

    case 'show': {
      const missionId = needId();
      const { view } = await deps.missions.open();
      const m = view.getMission(missionId);
      if (m === null) throw notFound(missionId);
      const file = await readMissionCharterFile(deps.storage, deps.dataDir, m.id);
      const runsOn = await resolveMissionRuntime(deps.env.runtime, {
        personalityId: m.personalityId,
        charter: file?.charter ?? null,
      });
      const ideas = view.listBacklog(m.id);
      const proposed = ideas.filter((i) => i.state === 'proposed').length;
      const status = await statusOf(deps, view, m);
      const latest = newestReportWithBody(view.listReports(m.id));
      const lines = [
        `${m.id}  ${m.state}  ${m.title}`,
        `Status: ${status.sentence}`,
        ...(status.verb === null ? [] : [`Next: ${status.verb}`]),
        ...(status.pausedClasses ?? []).map(
          (p) =>
            `Paused: ${p.class} (${p.failures} failures). Resume: ethos missions resume-class ${m.id} ${p.class}`,
        ),
        ...(latest === null
          ? []
          : [
              `Latest report (${latest.kind}, ${latest.sentAt ?? latest.createdAt}):`,
              latest.bodyMd,
            ]),
        ...levelModeLines(m),
      ];
      if (m.state === 'paused') lines.push(`Paused: ${m.pausedReason ?? m.pausedReasonCode ?? ''}`);
      if (m.stopReason) lines.push(`Stopped: ${m.stopReason}`);
      lines.push(`Ideas: ${ideas.length} (${proposed} waiting for review)`);
      const live = (await deps.missions.liveOf?.(m.id)) ?? null;
      if (live !== null) lines.push(`Now: ${live.now.sentence}`, ...itemRowLines(live));
      const asked = await deps.missions.openQuestions(m.id);
      if (asked.length > 0) {
        lines.push(
          `Questions waiting for you: ${asked.length} (read and answer: ethos missions questions ${m.id})`,
        );
      }
      lines.push(`Sha: ${m.charterSha256}`);
      lines.push(`Runs on: ${runsOn.line}`);
      return {
        lines,
        data: {
          mission: { ...missionWire(m), status },
          runsOn,
          ideas: ideas.length,
          questions: asked.map((q) => ({
            id: q.id,
            text: q.text,
            options: q.options.map((o) => o.label),
          })),
          latestReport: latest,
          now: live?.now ?? null,
          work: live?.items ?? [],
        },
      };
    }

    case 'watch':
      return runWatchVerb(needId(), rest, { missions: deps.missions, ...deps.watch });

    case 'pause': {
      const missionId = needId();
      const reason = reasonOf(rest) ?? 'paused from the terminal';
      return change(
        deps,
        missionId,
        { state: 'paused', pausedReason: { code: 'owner_paused', message: reason } },
        'paused',
      );
    }

    case 'activate': {
      const missionId = needId();
      agentShellGuard(deps, 'activating a mission');
      const { view } = await deps.missions.open();
      const m = view.getMission(missionId);
      if (m === null) throw notFound(missionId);
      const sha = optionOf(rest, '--sha');
      if (sha === undefined) {
        // Starting means starting the charter the owner read: print it, then ask for its sha back.
        const file = await readMissionCharterFile(deps.storage, deps.dataDir, m.id);
        const grants = Object.entries(file?.charter?.grant ?? {})
          .filter(([, v]) => {
            const json = JSON.stringify(v);
            return v !== undefined && v !== null && json !== '[]' && json !== '{}';
          })
          .map(([k]) => k);
        throw new EthosError({
          code: 'INVALID_INPUT',
          cause: [
            `activate needs --sha: starting "${m.title}" means starting the charter you read.`,
            ...levelModeLines(m),
            `Access it is given: ${grants.length ? grants.join(', ') : 'none'}`,
            `Sha: ${m.charterSha256}`,
          ].join('\n'),
          action: `Read it with "ethos missions show ${m.id}", then run "ethos missions activate ${m.id} --sha ${m.charterSha256}".`,
          details: { reason: 'sha_required', charterSha256: m.charterSha256 },
        });
      }
      const out = await change(
        deps,
        missionId,
        { state: 'active', expectedCharterSha256: sha },
        'started',
      );
      return {
        ...out,
        lines: [`${missionId}: started (charter ${sha})`],
        data: { ...out.data, charterSha256: sha },
      };
    }

    case 'resume':
      agentShellGuard(deps, 'resuming a mission');
      return change(deps, needId(), { state: 'active' }, 'resumed');

    case 'stop': {
      const missionId = needId();
      const reason = reasonOf(rest) ?? 'stopped from the terminal';
      return change(
        deps,
        missionId,
        { state: 'stopped', stopReason: { code: 'owner_stopped', message: reason } },
        'stopped',
      );
    }

    case 'questions': {
      const missionId = needId();
      const { view } = await deps.missions.open();
      if (view.getMission(missionId) === null) throw notFound(missionId);
      const asked = await deps.missions.openQuestions(missionId);
      const fyis = await deps.missions.recentFyis(missionId);
      return {
        lines: [
          ...(asked.length === 0 ? ['No open questions.'] : asked.flatMap(questionLines)),
          ...(fyis.length === 0 ? [] : ['', 'Decided for you:', ...fyis.flatMap(fyiLines)]),
        ],
        data: { questions: asked, fyis },
      };
    }

    case 'answer': {
      const [missionId, questionId, raw] = positionals(rest);
      if (missionId === undefined || questionId === undefined || raw === undefined) {
        throw invalid(
          'answer needs a mission id, a question id and an option (a number, a label, skip or undo)',
        );
      }
      // The owner's decision: an agent that could answer could approve its own request.
      // Pinned by `missions-cli-questions.test.ts`, "from an agent shell".
      agentShellGuard(deps, 'answering a question');
      const { view } = await deps.missions.open();
      if (view.getMission(missionId) === null) throw notFound(missionId);
      const asked = await deps.missions.openQuestions(missionId);
      const fyis = await deps.missions.recentFyis(missionId);
      const labels =
        asked.find((q) => q.id === questionId)?.options.map((o) => o.label) ??
        fyis.find((f) => f.id === questionId)?.options ??
        [];
      const option = parseAnswerOption(raw, labels);
      if (option === null) throw invalid(`"${raw}" is not an option of ${questionId}`);
      let result: Awaited<ReturnType<MissionsRuntime['answerQuestion']>>;
      try {
        result = await deps.missions.answerQuestion({ questionId, option, actor: 'cli' });
      } catch (err) {
        return refusal(err);
      }
      if (result === null) throw busy();
      if (!result.ok) {
        throw new EthosError({
          code: result.code === 'question_not_found' ? 'NOT_FOUND' : 'INVALID_INPUT',
          cause: `${questionId}: ${result.code.replaceAll('_', ' ')}`,
          action: `Nothing was changed. See the open questions with "ethos missions questions ${missionId}".`,
        });
      }
      return {
        lines: [
          `${questionId}: ${result.kind}${result.label ? ` (${result.label})` : ''}${result.note ? ` - ${result.note.replace('_', ' ')}` : ''}`,
        ],
        data: { result },
      };
    }

    case 'undo':
    case 'redo':
    case 'promote':
    case 'demote':
      return runUndoVerb(verb, positionals(rest), deps, (what) => agentShellGuard(deps, what));

    case 'resume-class':
      return runResumeClass(positionals(rest), deps, (what) => agentShellGuard(deps, what));

    case 'save':
      return runSaveVerb(positionals(rest), rest.includes('--confirm-widen'), deps, (what) =>
        agentShellGuard(deps, what),
      );

    case 'event':
      return runEventVerb(positionals(rest), deps, (what) => agentShellGuard(deps, what));

    case 'trace': {
      const missionId = needId();
      const { view } = await deps.missions.open();
      if (view.getMission(missionId) === null) throw notFound(missionId);
      const limitText = optionOf(rest, '--limit');
      const limit = limitText === undefined ? DEFAULT_TRACE_LIMIT : Number(limitText);
      if (!Number.isInteger(limit) || limit < 1) {
        throw invalid(`--limit is a whole number of 1 or more, not "${limitText ?? ''}"`);
      }
      const events = view.listEvents(missionId, { limit });
      const lines = events.map((e) => {
        const parent = e.parentId === null ? '' : `  <- ${e.parentId}`;
        const payload =
          e.payloadJson.length > 100 ? `${e.payloadJson.slice(0, 100)}…` : e.payloadJson;
        return `${e.at}  ${e.kind}  ${e.actor}  ${e.id}${parent}  ${payload}`;
      });
      return {
        lines: lines.length ? lines : ['No events.'],
        data: { events },
      };
    }

    case 'export': {
      const missionId = needId();
      const { view } = await deps.missions.open();
      const m = view.getMission(missionId);
      if (m === null) throw notFound(missionId);
      const file = await readMissionCharterFile(deps.storage, deps.dataDir, m.id);
      // Version 2 adds the ledgers the P6 exit checks read. Not exported: LLM usage rows per tick
      // (the usage ledger has no read by session key); `compare-mission-runs.mjs` prints "not in export".
      const extras = (await deps.missions.exportExtras?.(m.id)) ?? null;
      const doc = {
        exportVersion: 2,
        mission: missionWire(m),
        charterYaml: file?.yaml ?? null,
        versions: view.listVersions(m.id),
        milestones: view.listMilestones(m.id),
        backlog: view.listBacklog(m.id),
        reports: view.listReports(m.id),
        actions: view.listActions(m.id),
        events: view.listEvents(m.id),
        reservations: view.listReservations(m.id).map((r) => ({
          id: r.id,
          state: r.state,
          reservedUsd: r.reservedUsd,
          spentUsd: r.spentUsd,
          createdAt: r.createdAt,
          expiresAt: r.expiresAt,
          day: r.day,
        })),
        caps: extras?.caps ?? null,
        wakeups: view.listWakeups(m.id).map((w) => ({
          id: w.id,
          source: w.source,
          reason: w.reason,
          fireAt: w.fireAt,
          eventRef: w.eventRef,
          reservationId: w.reservationId,
          state: w.state,
          createdAt: w.createdAt,
          firedAt: w.firedAt,
        })),
        goals: extras?.goals ?? null,
      };
      return { lines: [], data: doc, raw: `${JSON.stringify(doc, null, 2)}\n` };
    }

    case 'idea': {
      const [missionId, itemId, decision] = positionals(rest);
      if (missionId === undefined || itemId === undefined) {
        throw invalid('idea needs a mission id, an idea id and adopt, reject or retry');
      }
      if (decision !== 'adopt' && decision !== 'reject' && decision !== 'retry') {
        throw invalid(`idea decision is adopt, reject or retry, not "${decision ?? ''}"`);
      }
      // All three decisions are the owner's: an agent that could reject could also bury the ideas it
      // dislikes, and one that could retry could spend on a goal the owner let fail.
      // Pinned by `missions-cli-reports-ideas.test.ts` "idea adopt and reject from an agent shell".
      const doing = { adopt: 'adopting', reject: 'rejecting', retry: 'retrying' }[decision];
      agentShellGuard(deps, `${doing} an idea`);
      const reason = reasonOf(rest);
      const { view } = await deps.missions.open();
      if (view.getMission(missionId) === null) throw notFound(missionId);
      let item: Awaited<ReturnType<MissionsRuntime['decideIdea']>>;
      try {
        item = await deps.missions.decideIdea(missionId, itemId, decision, 'cli', reason);
      } catch (err) {
        return refusal(err);
      }
      if (item === null) throw busy();
      return {
        lines: [`${missionId}: idea ${item.id} ${item.state}`],
        data: { item: { id: item.id, state: item.state } },
      };
    }

    case 'settings': {
      const current = { ...(await readMissionsSettings(deps.storage, deps.dataDir)) };
      const sha = await readMissionsSettingsSha256(deps.storage, deps.dataDir);
      const [op, key, value] = rest;
      if (op === undefined) {
        return { lines: renderSettings(current), data: { settings: current } };
      }
      if (op !== 'set' && op !== 'unset') throw invalid(`unknown settings operation "${op}"`);
      if (key === undefined || !SETTING_KEYS.includes(key)) {
        throw invalid(
          `"${key ?? ''}" is not a missions setting`,
          `Keys: ${SETTING_KEYS.join(', ')}.`,
        );
      }
      const next: Record<string, unknown> = { ...current };
      if (op === 'unset') delete next[key];
      else if (value === undefined) throw invalid(`settings set ${key} needs a value`);
      else next[key] = settingValue(key, value);
      if (settingsWiden(current, next)) agentShellGuard(deps, 'widening a mission limit');
      // Same check as the web pane: the block must still be the one this command read.
      const saved = await saveMissionsSettings(deps.storage, deps.dataDir, next, {
        expectedSha256: sha,
      });
      if (saved.ok === false && saved.busy === true) throw busy();
      if (!saved.ok) {
        throw invalid(
          saved.conflict === true
            ? 'settings_conflict: the missions settings changed while this command ran'
            : saved.error,
          saved.conflict === true
            ? 'Nothing was changed. Run the command again.'
            : 'Nothing was changed.',
        );
      }
      return {
        lines: [
          ...renderSettings(saved.settings),
          'Saved. A running host reads it on its next tick.',
        ],
        data: { settings: saved.settings },
      };
    }

    case 'preflight': {
      if (id === undefined) throw invalid('preflight needs a charter file or a mission id');
      // A path (a slash or a .yaml name) is a charter file; anything else is a saved mission's id.
      const isFile = /[\\/]|\.ya?ml$/i.test(id);
      const yaml = isFile
        ? await deps.storage.read(id)
        : ((await readMissionCharterFile(deps.storage, deps.dataDir, id))?.yaml ?? null);
      if (yaml === null) {
        throw isFile
          ? new EthosError({
              code: 'FILE_NOT_FOUND',
              cause: `${id} does not exist`,
              action: 'Pass the path of a charter.yaml, or the id of a saved mission.',
            })
          : new EthosError({
              code: 'NOT_FOUND',
              cause: `no saved mission "${id}"`,
              action:
                'Check the ids with "ethos missions list", or pass the path of a charter.yaml.',
            });
      }
      const result = await runMissionPreflight({
        storage: deps.storage,
        dataDir: deps.dataDir,
        env: deps.env,
        yaml,
      });
      return {
        lines: renderPreflight(result),
        data: { ok: result.ok, checks: result.checks },
        exitCode: result.ok ? 0 : 1,
      };
    }

    default:
      throw invalid(`unknown subcommand "${verb}"`);
  }
}

/** The CLI entry: opens a standalone runtime, runs one verb, prints, closes. */
export async function runMissions(argv: string[], config: EthosConfig): Promise<void> {
  const { json, args } = splitJson(argv);
  const storage = getStorage();
  const dataDir = ethosDir();
  const personalities = await loadPersonalityRegistry();
  const env = createMissionEnvironment({
    personalities,
    config: async () => config,
    secrets: await getSecretsResolver(),
    initiativeSaved: createInitiativeSavedProbe({ storage, dataDir }),
    stateDir: dataDir,
  });
  const standalone = createStandaloneMissions({
    storage,
    dataDir,
    personalities,
    probes: env.probes,
    defaultSandboxProvider: env.defaultSandboxProvider,
    // The posture and the coding-agent check read this config (F5): without it no level 1 mission activates here.
    config,
    // The same host git the loop host builds (`buildInfrastructure`: `hostGit: { stateDir: dataDir }`),
    // so `undo` / `redo` of a push or merge work here (missions-cli-standalone-config.test.ts).
    hostGit: { stateDir: dataDir },
  });
  // `watch` runs until Ctrl-C: the signal ends its loop so the runtime is disposed below. Only `watch`
  // takes SIGINT over; every other verb keeps the default exit.
  const stop = new AbortController();
  const onSigint = (): void => stop.abort();
  if (args[0] === 'watch') process.once('SIGINT', onSigint);
  try {
    const out = await runMissionsCommand(args, {
      missions: standalone.missions,
      storage,
      dataDir,
      env,
      shellEnv: process.env,
      watch: { print: (line) => console.log(line), signal: stop.signal },
    });
    // Awaited: a big export piped to `jq` is cut at the pipe buffer if the process exits first.
    if (out.raw !== undefined) await writeStdout(out.raw);
    else if (json) await writeStdout(`${JSON.stringify({ ok: true, ...out.data })}\n`);
    else for (const line of out.lines) console.log(line);
    if (out.exitCode) process.exitCode = out.exitCode;
  } finally {
    process.off('SIGINT', onSigint);
    await standalone.dispose();
  }
}
