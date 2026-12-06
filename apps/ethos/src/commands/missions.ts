import { type EthosConfig, ethosDir } from '@ethosagent/config';
import {
  CONSTITUTION_MISSIONS_KEYS,
  EthosError,
  type Mission,
  type Storage,
} from '@ethosagent/types';
import {
  createMissionEnvironment,
  createStandaloneMissions,
  LEVEL_LABELS,
  type MissionChange,
  type MissionEnvironment,
  type MissionsRuntime,
  MODE_LABELS,
  missionErrorOf,
  type PreflightCheck,
  type PreflightResult,
  readMissionCharterFile,
  readMissionsSettings,
  resolveMissionRuntime,
  runMissionPreflight,
  saveMissionsSettings,
} from '@ethosagent/wiring';
import { splitJson, writeJson } from '../json-output';
import { getSecretsResolver, getStorage, loadPersonalityRegistry } from '../wiring';

// ethos missions list | show <id> | pause <id> [--reason <text>] | resume <id> | stop <id> [--reason <text>]
//               | trace <id> | export <id> | settings [set <key> <value> | unset <key>]
//               | preflight <charter.yaml>
//
// The P1 verbs (plan missions Task 1.9). Every verb is the same operation the web page runs
// (`apps/web-api/src/services/missions.service.ts`): reads go through `MissionsRuntime.open()`
// (a read-only projection), writes through `MissionsRuntime.transition` / `save`, which take
// `missions.write.lock`. A write is made as actor `cli`, set HERE and nowhere else on this surface:
// there is no flag or argument that names an actor. A held lock is `DB_BUSY` (retryable).
// `preflight` saves nothing and ticks nothing, and exits 1 when any check fails.
// Pinned by `__tests__/missions-cli.test.ts`.

const USAGE =
  'Usage: ethos missions (list | show <id> | pause <id> [--reason <text>] | resume <id> | stop <id> [--reason <text>] | trace <id> | export <id> | settings [set <key> <value> | unset <key>] | preflight <charter.yaml>) [--json]';

const invalid = (cause: string, action = USAGE): EthosError =>
  new EthosError({ code: 'INVALID_INPUT', cause, action });

const notFound = (id: string): EthosError =>
  new EthosError({
    code: 'NOT_FOUND',
    cause: `mission "${id}" does not exist`,
    action: 'Check the id with "ethos missions list".',
  });

export interface MissionsCommandDeps {
  missions: Pick<MissionsRuntime, 'open' | 'transition'>;
  storage: Storage;
  dataDir: string;
  env: MissionEnvironment;
}

export interface MissionsOutput {
  lines: string[];
  data: Record<string, unknown>;
  /** Printed as is, without a trailing newline added (`export`). */
  raw?: string;
  /** Process exit code when not 0 (`preflight` with a failed check). */
  exitCode?: number;
}

const MISSION_COLUMNS = (m: Mission): string =>
  `${m.id}  ${m.personalityId}  ${m.state}  ${m.title}`;

const positional = (rest: readonly string[]): string | undefined => {
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i] as string;
    if (a === '--reason') {
      i++;
      continue;
    }
    if (!a.startsWith('-')) return a;
  }
  return undefined;
};

function reasonOf(rest: readonly string[]): string | undefined {
  const at = rest.indexOf('--reason');
  if (at === -1) return undefined;
  const text = rest[at + 1];
  if (text === undefined || text.startsWith('--')) throw invalid('--reason needs a text');
  return text;
}

/** The check ids as a person reads them (plan missions, `preflight` sample). */
const CHECK_LABELS: Record<PreflightCheck['id'], string> = {
  schema: 'charter schema and constitution ceilings',
  personality: 'personality resolves',
  llm_key: 'LLM provider key present',
  judge_family: 'judge from a different model family',
  sandbox_provider: 'sandbox provider reachable',
  coding_agent: 'coding agent installed',
  local_deploy: 'Docker running; deploy ports free',
  owner_channel: 'owner channel adapter configured',
};
const STATUS_WORD: Record<PreflightCheck['status'], string> = {
  pass: 'PASS',
  fail: 'FAIL',
  warn: 'WARN',
  skipped: 'SKIP',
};

export function renderPreflight(result: PreflightResult): string[] {
  const lines = result.checks.map((c) => {
    const detail = c.message ? `: ${c.message}` : '';
    const fix = c.status === 'pass' || c.status === 'skipped' || !c.fix ? '' : `. Fix: ${c.fix}`;
    return `${STATUS_WORD[c.status].padEnd(4)}  ${c.id}  ${CHECK_LABELS[c.id]}${detail}${fix}`;
  });
  const count = (s: PreflightCheck['status']) => result.checks.filter((c) => c.status === s).length;
  const warn = count('warn');
  const skipped = count('skipped');
  lines.push(
    `${count('fail')} failed, ${warn} ${warn === 1 ? 'warning' : 'warnings'}, ${skipped} skipped`,
  );
  return lines;
}

/** The typed error a write refusal becomes. A busy lock is retryable. */
function refusal(err: unknown): never {
  if (err instanceof EthosError) throw err;
  const coded = missionErrorOf(err);
  if (coded?.code === 'mission_not_found') {
    throw new EthosError({
      code: 'NOT_FOUND',
      cause: coded.message || 'mission does not exist',
      action: 'Check the id with "ethos missions list".',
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
  verb: 'paused' | 'resumed' | 'stopped',
): Promise<MissionsOutput> {
  const { view } = await deps.missions.open();
  if (view.getMission(id) === null) throw notFound(id);
  let moved: Mission | null;
  try {
    moved = await deps.missions.transition(id, change, 'cli');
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
      return {
        lines: rows.length
          ? ['id  personality  state  title', ...rows.map(MISSION_COLUMNS)]
          : ['No missions.'],
        data: { missions: rows.map(missionWire) },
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
      const lines = [
        `${m.id}  ${m.state}  ${m.title}`,
        `Personality: ${m.personalityId}`,
        `Allowed: ${LEVEL_LABELS[m.level].label}. ${LEVEL_LABELS[m.level].means}`,
        `Decides: ${MODE_LABELS[m.mode].label}. ${MODE_LABELS[m.mode].means}`,
      ];
      if (m.state === 'paused') lines.push(`Paused: ${m.pausedReason ?? m.pausedReasonCode ?? ''}`);
      if (m.stopReason) lines.push(`Stopped: ${m.stopReason}`);
      lines.push(`Ideas: ${ideas.length} (${proposed} waiting for review)`);
      lines.push(`Runs on: ${runsOn.line}`);
      return { lines, data: { mission: missionWire(m), runsOn, ideas: ideas.length } };
    }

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

    case 'resume':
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

    case 'trace': {
      const missionId = needId();
      const { view } = await deps.missions.open();
      if (view.getMission(missionId) === null) throw notFound(missionId);
      const events = view.listEvents(missionId);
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
      const doc = {
        mission: missionWire(m),
        charterYaml: file?.yaml ?? null,
        versions: view.listVersions(m.id),
        milestones: view.listMilestones(m.id),
        backlog: view.listBacklog(m.id),
        actions: view.listActions(m.id),
        events: view.listEvents(m.id),
      };
      return { lines: [], data: doc, raw: `${JSON.stringify(doc, null, 2)}\n` };
    }

    case 'settings': {
      const current = { ...(await readMissionsSettings(deps.storage, deps.dataDir)) };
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
      const saved = await saveMissionsSettings(deps.storage, deps.dataDir, next);
      if (!saved.ok) throw invalid(saved.error, 'Nothing was changed.');
      return {
        lines: [
          ...renderSettings(saved.settings),
          'Saved. A running host reads it on its next tick.',
        ],
        data: { settings: saved.settings },
      };
    }

    case 'preflight': {
      if (id === undefined) throw invalid('preflight needs a charter file');
      const yaml = await deps.storage.read(id);
      if (yaml === null) {
        throw new EthosError({
          code: 'FILE_NOT_FOUND',
          cause: `${id} does not exist`,
          action: 'Pass the path of a charter.yaml.',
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
  });
  const standalone = createStandaloneMissions({
    storage,
    dataDir,
    personalities,
    probes: env.probes,
    defaultSandboxProvider: env.defaultSandboxProvider,
  });
  try {
    const out = await runMissionsCommand(args, {
      missions: standalone.missions,
      storage,
      dataDir,
      env,
    });
    if (out.raw !== undefined) process.stdout.write(out.raw);
    else if (json) writeJson({ ok: true, ...out.data });
    else for (const line of out.lines) console.log(line);
    if (out.exitCode) process.exitCode = out.exitCode;
  } finally {
    await standalone.dispose();
  }
}
