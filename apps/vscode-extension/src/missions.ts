// Missions in the VS Code extension (missions task 5.5): status in the personality chrome, and the
// commands answer, pause, undo. The extension has no dependencies and talks to Ethos through the
// `ethos` CLI it already spawns, so each call is `ethos missions <verb> ... --json` (the owner's
// terminal surface, actor `cli`). The status sentence is the `status.sentence` the CLI prints from
// `renderMissionStatus` (apps/ethos/src/commands/missions.ts `list`); this file never composes one.
// Pure of the `vscode` module so it is unit-testable; `mission-commands.ts` binds it to the UI.
// Tests: `__tests__/missions-surface-matrix-clients.test.ts`.

/** Runs `ethos <args>` and resolves with stdout; rejects on a non-zero exit. */
export type RunEthos = (args: string[]) => Promise<string>;

export interface MissionRow {
  id: string;
  personalityId: string;
  title: string;
  state: string;
  sentence: string;
}

export interface MissionQuestionRow {
  id: string;
  text: string;
  options: string[];
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null;
}

function str(v: unknown): string | null {
  return typeof v === 'string' ? v : null;
}

// Built dynamically: biome's noControlCharactersInRegex rejects a literal. Keeps \n and \t.
const ESC_SEQ = new RegExp(
  '\\u001b(?:\\[[0-?]*[ -/]*[@-~]|\\][^\\u0007\\u001b]*(?:\\u0007|\\u001b\\\\)|.)',
  'g',
);
const CONTROL = new RegExp('[\\u0000-\\u0008\\u000b-\\u001f\\u007f-\\u009f]', 'g');

/** Text from a mission (title, sentence, question): no escape sequence and no control character. */
const plain = (s: string): string => s.replace(ESC_SEQ, '').replace(CONTROL, '');

/** `$(name)` renders a codicon in a status bar item; `\$(` shows it literally. */
export function escapeCodicons(s: string): string {
  return s.replaceAll('$(', '\\$(');
}

/**
 * An id goes to the CLI as an argument. A leading `-` would be read as a flag, so only the shapes
 * Ethos ids have are allowed (`apps/ethos/src/commands/missions.ts` has no `--` terminator to rely on).
 * Pinned by "an id that could be read as a CLI flag" in the matrix test.
 */
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]*$/;
function safeId(id: string): string {
  if (!SAFE_ID.test(id)) throw new Error('invalid id');
  return id;
}

function parseJson(stdout: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(stdout);
  if (!isRecord(parsed) || parsed.ok !== true) throw new Error('ethos missions failed');
  return parsed;
}

export function parseMissionList(stdout: string): MissionRow[] {
  const missions = parseJson(stdout).missions;
  if (!Array.isArray(missions)) return [];
  const rows: MissionRow[] = [];
  for (const m of missions) {
    if (!isRecord(m)) continue;
    const id = str(m.id);
    const personalityId = str(m.personalityId);
    const title = str(m.title);
    const state = str(m.state);
    const sentence = isRecord(m.status) ? str(m.status.sentence) : null;
    if (id && personalityId && title && state && sentence !== null) {
      rows.push({ id, personalityId, title: plain(title), state, sentence: plain(sentence) });
    }
  }
  return rows;
}

export function parseQuestions(stdout: string): MissionQuestionRow[] {
  const questions = parseJson(stdout).questions;
  if (!Array.isArray(questions)) return [];
  const rows: MissionQuestionRow[] = [];
  for (const q of questions) {
    if (!isRecord(q) || !Array.isArray(q.options)) continue;
    const id = str(q.id);
    const text = str(q.text);
    if (!id || text === null) continue;
    const options = q.options.flatMap((o) =>
      isRecord(o) && str(o.label) ? [plain(String(o.label))] : [],
    );
    rows.push({ id, text: plain(text), options });
  }
  return rows;
}

/**
 * The status-bar text for the open personality: the sentence of its first live mission, or null
 * when it has none (nothing is shown rather than a made-up line).
 */
export function chromeStatus(rows: readonly MissionRow[], personalityId: string): string | null {
  const live = rows.find(
    (r) =>
      r.personalityId === personalityId &&
      (r.state === 'active' || r.state === 'paused' || r.state === 'draft'),
  );
  return live === undefined ? null : live.sentence;
}

export function createMissionsClient(run: RunEthos) {
  return {
    async list(): Promise<MissionRow[]> {
      return parseMissionList(await run(['missions', 'list', '--json']));
    },
    async questions(missionId: string): Promise<MissionQuestionRow[]> {
      return parseQuestions(await run(['missions', 'questions', safeId(missionId), '--json']));
    },
    async answer(missionId: string, questionId: string, optionIndex: number): Promise<void> {
      await run([
        'missions',
        'answer',
        safeId(missionId),
        safeId(questionId),
        String(optionIndex),
        '--json',
      ]);
    },
    async pause(missionId: string): Promise<void> {
      await run(['missions', 'pause', safeId(missionId), '--json']);
    },
    async undo(missionId: string, actionId: string): Promise<void> {
      await run(['missions', 'undo', safeId(missionId), safeId(actionId), '--json']);
    },
  };
}
