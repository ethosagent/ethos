import type { Mission, MissionActor, PersonalityRegistry } from '@ethosagent/types';
import type { MissionsRuntime, missionStatusOf } from '@ethosagent/wiring';

// The missions port of the MCP and ACP servers (plan missions Task 5.5, surface table row "MCP
// server, ACP server": read, answer, pause, resume, undo; create stays a draft; widen is refused).
//
// Guarantees and their enforcers:
// - "The status text is `renderMissionStatus`'s sentence, never composed here": every row's `status`
//   comes from the injected `statusOf`, which the host binds to wiring's `missionStatusOf`
//   (packages/wiring/src/mission-surface.ts, which calls `renderMissionStatus`). Pinned by
//   apps/web-api/src/__tests__/missions-surface-matrix.test.ts.
// - "Create is a draft": `createDraft` saves as the non-owner actor `system`; MissionCharterService.save
//   refuses a non-owner widen and a non-owner change to an existing mission without the file's SHA
//   (`expected_sha_required`), and a new mission is a draft (extensions/mission-runner/src/charter-service.ts,
//   pinned by charter-widen-confirm.test.ts there). This port has no widen or confirm method.

export interface MissionRow {
  id: string;
  personalityId: string;
  title: string;
  state: string;
  /** The `renderMissionStatus` sentence. */
  status: string;
  verb: string | null;
}

export interface MissionQuestionRow {
  id: string;
  text: string;
  options: string[];
  recommended?: number;
}

export type MissionPortResult<T extends object = object> =
  | ({ ok: true } & T)
  | { ok: false; code: string; message: string };

/** What the MCP and ACP mission tools call. Structurally the same interface as the ACP server's own. */
export interface MissionsClientPort {
  list(personalityId?: string): Promise<MissionRow[]>;
  get(id: string): Promise<(MissionRow & { questions: MissionQuestionRow[] }) | null>;
  answer(questionId: string, option: number | 'skip'): Promise<MissionPortResult<{ kind: string }>>;
  pause(id: string, reason?: string): Promise<MissionPortResult<{ state: string }>>;
  resume(id: string): Promise<MissionPortResult<{ state: string }>>;
  undo(actionId: string): Promise<MissionPortResult>;
  createDraft(yaml: string): Promise<MissionPortResult<{ id: string; state: string }>>;
}

export interface MissionsClientPortDeps {
  runtime: Pick<
    MissionsRuntime,
    'open' | 'transition' | 'answerQuestion' | 'undoAction' | 'openQuestions' | 'save'
  >;
  personalities: Pick<PersonalityRegistry, 'get'>;
  /** `missions.enabled` from the constitution, read live. */
  enabled(): Promise<boolean>;
  /** wiring's `missionStatusOf`: the one place `renderMissionStatus` is called for a surface. */
  statusOf: typeof missionStatusOf;
  /**
   * The identity for pause and skip. It is an owner id, so it could approve; `answer` therefore
   * accepts only `skip` and `resume`/`undo` are refused whatever this is
   * (`__tests__/missions-port.test.ts`). Do not
   * treat it as proof that the caller is the owner: a connected agent is not.
   */
  actor: MissionActor;
}

const OWNER_VERB_MESSAGE =
  'a connected client cannot resume a mission or undo an action; use the web, the terminal or an owner card';

const busy = (): { ok: false; code: string; message: string } => ({
  ok: false,
  code: 'missions_busy',
  message: 'another process is changing missions; try again',
});

const codeOf = (err: unknown): { code: string; message: string } => {
  const m = err instanceof Error ? /^([a-z][a-z0-9_]*): ([\s\S]*)$/.exec(err.message) : null;
  if (m?.[1] !== undefined) return { code: m[1], message: m[2] ?? '' };
  throw err;
};

export function createMissionsClientPort(deps: MissionsClientPortDeps): MissionsClientPort {
  const row = async (
    m: Mission,
    view: Parameters<typeof missionStatusOf>[1],
  ): Promise<MissionRow> => {
    const name = deps.personalities.get(m.personalityId)?.name ?? null;
    const s = deps.statusOf(m, view, { personalityName: name, enabled: await deps.enabled() });
    return {
      id: m.id,
      personalityId: m.personalityId,
      title: m.title,
      state: m.state,
      status: s.sentence,
      verb: s.verb,
    };
  };

  const change = async (
    id: string,
    to: Parameters<MissionsClientPortDeps['runtime']['transition']>[1],
  ): Promise<MissionPortResult<{ state: string }>> => {
    const { view } = await deps.runtime.open();
    if (view.getMission(id) === null) {
      return { ok: false, code: 'mission_not_found', message: `mission "${id}" does not exist` };
    }
    try {
      const moved = await deps.runtime.transition(id, to, deps.actor);
      return moved === null ? busy() : { ok: true, state: moved.state };
    } catch (err) {
      return { ok: false, ...codeOf(err) };
    }
  };

  return {
    async list(personalityId) {
      const { view } = await deps.runtime.open();
      const rows: MissionRow[] = [];
      for (const m of view.listMissions()) {
        if (personalityId !== undefined && m.personalityId !== personalityId) continue;
        rows.push(await row(m, view));
      }
      return rows;
    },
    async get(id) {
      const { view } = await deps.runtime.open();
      const m = view.getMission(id);
      if (m === null) return null;
      const questions = (await deps.runtime.openQuestions(id)).map((q) => ({
        id: q.id,
        text: q.text,
        options: q.options.map((o) => o.label),
        ...(q.recommended === undefined ? {} : { recommended: q.recommended }),
      }));
      return { ...(await row(m, view)), questions };
    },
    async answer(questionId, option) {
      // This port runs as `deps.actor`, an owner id that may approve; a connected agent must not.
      if (option !== 'skip') {
        return {
          ok: false,
          code: 'owner_surface_required',
          message: 'a connected client can only skip a question',
        };
      }
      try {
        const r = await deps.runtime.answerQuestion({ questionId, option, actor: deps.actor });
        if (r === null) return busy();
        return r.ok
          ? { ok: true, kind: r.kind }
          : { ok: false, code: r.code, message: r.code.replaceAll('_', ' ') };
      } catch (err) {
        return { ok: false, ...codeOf(err) };
      }
    },
    pause: (id, reason) =>
      change(id, {
        state: 'paused',
        pausedReason: { code: 'owner_paused', message: reason ?? 'paused from a connected client' },
      }),
    // MSN-001, defence in depth behind tools/missions.ts and apps/acp-server/src/missions.ts.
    // Pinned by `__tests__/missions-port.test.ts`.
    resume: async () => ({
      ok: false,
      code: 'owner_surface_required',
      message: OWNER_VERB_MESSAGE,
    }),
    undo: async () => ({ ok: false, code: 'owner_surface_required', message: OWNER_VERB_MESSAGE }),
    async createDraft(yaml) {
      try {
        const r = await deps.runtime.save({ yaml, actor: { id: 'system' } });
        return r.ok
          ? { ok: true, id: r.mission.id, state: r.mission.state }
          : { ok: false, code: r.code, message: r.message };
      } catch (err) {
        return { ok: false, ...codeOf(err) };
      }
    },
  };
}
