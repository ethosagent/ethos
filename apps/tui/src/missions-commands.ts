import {
  type MissionsReadView,
  type MissionsRuntime,
  missionStatusOf,
  undoRefusal,
} from '@ethosagent/wiring';
import type { ExternalSlashCommands } from './components/App';

// `/missions` in the TUI (missions task 5.5): list, status, answer, pause, resume, undo. No YAML
// editor and no widening: it calls only `transition` to `paused` or `active`, `answerQuestion` and
// `undoAction`, the same runtime paths `ethos missions` runs (apps/ethos/src/commands/missions.ts).
// The status sentence is `missionStatusOf` -> `renderMissionStatus`; this file composes none.
//
// OWNER: the TUI is the owner's terminal (D16). Actor `owner:tui:local`. The three owner-only verbs
// (resume, answer, undo) refuse when the process was started from an agent's shell, the way the CLI's
// `agentShellGuard` does: the host passes `agentShell` from `ETHOS_AGENT_SHELL`. LIMITATION: a
// question the web page alone may approve (`webOnly`) is refused by `MissionDecisionService.decide`
// for this actor; approve it on the web or with `ethos missions answer`.
// Tests: `__tests__/missions-surface-matrix-clients.test.ts`.

const ACTOR = 'owner:tui:local';

// Built dynamically: biome's noControlCharactersInRegex rejects a literal (same as core's ANSI_RE).
const ESC_SEQ = new RegExp(
  '\\u001b(?:\\[[0-?]*[ -/]*[@-~]|\\][^\\u0007\\u001b]*(?:\\u0007|\\u001b\\\\)|.)',
  'g',
);
const CONTROL_RE = new RegExp('[\\u0000-\\u0008\\u000b-\\u001f\\u007f-\\u009f]', 'g');

/**
 * A title or sentence is owner- or agent-written text: strip escape sequences (CSI, OSC, two-byte)
 * and any remaining C0/C1 control character before it reaches the terminal (apps may not import
 * core's `stripAnsiEscapes`, archcheck l5-apps-through-wiring). Newlines survive (the output is
 * multi-line). Pinned by `__tests__/missions-surface-matrix-clients.test.ts` ("control characters
 * and escape sequences in a title").
 */
const plain = (text: string): string => text.replace(ESC_SEQ, '').replace(CONTROL_RE, '');

type View = Pick<MissionsReadView, 'listMissions' | 'getMission' | 'listEvents' | 'listBacklog'>;

export interface TuiMissionsDeps {
  missions: {
    open(): Promise<{ view: View }>;
    transition: MissionsRuntime['transition'];
    openQuestions: MissionsRuntime['openQuestions'];
    answerQuestion: MissionsRuntime['answerQuestion'];
    undoAction: MissionsRuntime['undoAction'];
  };
  /** The display name of a personality, or null when it is missing. */
  personalityName(id: string): string | null;
  /** `missions.enabled` from the constitution. */
  enabled(): Promise<boolean>;
  /** True when the process was started from an agent's shell (`ETHOS_AGENT_SHELL=1`). */
  agentShell?: boolean;
}

const USAGE =
  'Usage: /missions [list | status <id> | answer <id> <questionId> <option|skip> | pause <id> | resume <id> | undo <actionId>]';
const BUSY = 'Another Ethos process is writing missions. Try again in a few seconds.';
const OWNER_ONLY = (what: string): string =>
  `${what} is for the owner and this session was started from an agent's shell. Run it in your own terminal.`;

export function createMissionsSlashCommands(deps: TuiMissionsDeps): ExternalSlashCommands {
  async function statusLine(id: string): Promise<string> {
    const { view } = await deps.missions.open();
    const m = view.getMission(id);
    if (m === null) return `No mission "${id}".`;
    const s = missionStatusOf(m, view, {
      personalityName: deps.personalityName(m.personalityId),
      enabled: await deps.enabled(),
    });
    return plain(`${m.id}  ${m.title}\n${s.sentence}${s.verb === null ? '' : `  [${s.verb}]`}`);
  }

  async function list(): Promise<string> {
    const { view } = await deps.missions.open();
    const rows = view.listMissions();
    if (rows.length === 0) return 'No missions.';
    const enabled = await deps.enabled();
    return rows
      .map((m) => {
        const s = missionStatusOf(m, view, {
          personalityName: deps.personalityName(m.personalityId),
          enabled,
        });
        return plain(`${m.id}  ${m.title}  ${s.sentence}`);
      })
      .join('\n');
  }

  async function move(id: string, state: 'paused' | 'active'): Promise<string> {
    try {
      const moved = await deps.missions.transition(
        id,
        state === 'paused'
          ? { state, pausedReason: { code: 'owner_paused', message: 'paused from the TUI' } }
          : { state },
        ACTOR,
      );
      if (moved === null) return BUSY;
      return `${moved.id}: ${state === 'paused' ? 'paused' : 'resumed'}`;
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
  }

  async function answer(id: string, questionId: string, raw: string): Promise<string> {
    const asked = await deps.missions.openQuestions(id);
    const labels = asked.find((q) => q.id === questionId)?.options.map((o) => o.label) ?? [];
    const word = raw.trim().toLowerCase();
    let option: number | 'skip' | null = null;
    if (word === 'skip') option = 'skip';
    else if (/^\d+$/.test(word) && Number(word) < labels.length) option = Number(word);
    else {
      const i = labels.findIndex((l) => l.toLowerCase() === word);
      option = i >= 0 ? i : null;
    }
    if (option === null) return `"${raw}" is not an option of ${questionId}.`;
    try {
      const r = await deps.missions.answerQuestion({ questionId, option, actor: ACTOR });
      if (r === null) return BUSY;
      if (!r.ok) return `${questionId}: ${r.code.replaceAll('_', ' ')}. Nothing was changed.`;
      return `${questionId}: ${r.kind}${r.label ? ` (${r.label})` : ''}`;
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
  }

  async function undo(actionId: string): Promise<string> {
    try {
      const r = await deps.missions.undoAction(actionId, ACTOR);
      if (r === null) return BUSY;
      if (!r.ok) return `${undoRefusal(r.code).message} Nothing was changed.`;
      return `${actionId}: undone`;
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
  }

  return {
    list: () => [
      {
        name: 'missions',
        description: 'Missions: list, status, answer, pause, resume, undo',
        usage: '/missions [list|status|answer|pause|resume|undo]',
      },
    ],
    async dispatch(name, args) {
      if (name !== 'missions') return null;
      const [verb = 'list', a, b, ...rest] = args.trim().split(/\s+/).filter(Boolean);
      // The rest of the line is the option, so a label such as "Do not allow" works unquoted.
      const c = rest.length === 0 ? undefined : rest.join(' ');
      const guarded = (what: string): string | null =>
        deps.agentShell === true ? OWNER_ONLY(what) : null;
      switch (verb) {
        case 'list':
          return list();
        case 'status':
          return a === undefined ? USAGE : statusLine(a);
        case 'pause':
          return a === undefined ? USAGE : move(a, 'paused');
        case 'resume':
          if (a === undefined) return USAGE;
          return guarded('Resuming a mission') ?? move(a, 'active');
        case 'answer':
          if (a === undefined || b === undefined || c === undefined) return USAGE;
          return guarded('Answering a question') ?? answer(a, b, c);
        case 'undo':
          if (a === undefined) return USAGE;
          return guarded('Undoing an action') ?? undo(a);
        default:
          return USAGE;
      }
    },
  };
}
