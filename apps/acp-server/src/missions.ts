// ACP mission methods (plan missions Task 5.5, surface table row "MCP server, ACP server"):
// `missions/list`, `missions/get`, `missions/answer`, `missions/pause`, `missions/resume`,
// `missions/undo`, `missions/create` (a draft) and `missions/widen` (always refused).
//
// Guarantees and their enforcers:
// - "A widen call is refused with `owner_surface_required` and reaches nothing": `handleMissionsRpc`
//   answers it before touching the port, and `AcpMissionsPort` has no widen method. Pinned by
//   `__tests__/missions-rpc.test.ts` and apps/web-api/src/__tests__/missions-surface-matrix.test.ts.
// - "A connected agent can never approve": `missions/answer` accepts only `skip` (also in team mode,
//   `serve-acp`, which shares this handler); an option number is refused with `owner_surface_required`
//   before the port. Pinned by `__tests__/missions-rpc.test.ts` ("a numeric option ... is refused").
// - "A connected agent can never resume a mission or undo an action": `missions/resume` and
//   `missions/undo` are refused with `owner_surface_required` before the port (MSN-001). Pinned by
//   `__tests__/missions-rpc.test.ts`.
// - "Status text is `renderMissionStatus`'s": rows come from the port, which the host builds with
//   `createMissionsClientPort` (apps/mcp-server/src/missions-port.ts, which takes wiring's
//   `missionStatusOf`). This package never composes a status sentence.

export const OWNER_SURFACE_REQUIRED = 'owner_surface_required';

type PortResult<T extends object = object> =
  | ({ ok: true } & T)
  | { ok: false; code: string; message: string };

interface Row {
  id: string;
  personalityId: string;
  title: string;
  state: string;
  status: string;
  verb: string | null;
}

/** Structurally `MissionsClientPort` of @ethosagent/mcp-server; declared here so the packages stay independent. */
export interface AcpMissionsPort {
  list(personalityId?: string): Promise<Row[]>;
  get(id: string): Promise<(Row & { questions: unknown[] }) | null>;
  answer(questionId: string, option: number | 'skip'): Promise<PortResult<{ kind: string }>>;
  pause(id: string, reason?: string): Promise<PortResult<{ state: string }>>;
  resume(id: string): Promise<PortResult<{ state: string }>>;
  undo(actionId: string): Promise<PortResult>;
  createDraft(yaml: string): Promise<PortResult<{ id: string; state: string }>>;
}

export type MissionsRpcOutcome =
  | { result: unknown }
  | { error: { code: number; message: string } }
  | null;

const MISSIONS_PREFIX = 'missions/';
const INVALID = -32602;
const REFUSED = -32000;

const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);
const invalid = (message: string): MissionsRpcOutcome => ({ error: { code: INVALID, message } });
const refused = (r: { code: string; message: string }): MissionsRpcOutcome => ({
  error: { code: REFUSED, message: `${r.code}: ${r.message}` },
});

/** `null` when `method` is not a `missions/*` method, so the caller's own dispatch carries on. */
export async function handleMissionsRpc(
  port: AcpMissionsPort | undefined,
  method: string,
  params: unknown,
): Promise<MissionsRpcOutcome> {
  if (!method.startsWith(MISSIONS_PREFIX)) return null;
  if (method === 'missions/widen') {
    return refused({
      code: OWNER_SURFACE_REQUIRED,
      message: 'widening a mission is made on the web, in the terminal or by an owner tap',
    });
  }
  if (port === undefined) return { error: { code: REFUSED, message: 'Missions are not enabled' } };
  const p: Record<string, unknown> =
    typeof params === 'object' && params !== null ? Object.fromEntries(Object.entries(params)) : {};
  const id = str(p.missionId);
  switch (method) {
    case 'missions/list':
      return { result: { missions: await port.list(str(p.personalityId)) } };
    case 'missions/get': {
      if (id === undefined) return invalid('missionId is required');
      const m = await port.get(id);
      return m === null
        ? refused({ code: 'mission_not_found', message: `mission "${id}" does not exist` })
        : { result: m };
    }
    case 'missions/answer': {
      const questionId = str(p.questionId);
      const option = p.option === 'skip' ? 'skip' : p.option;
      if (questionId === undefined || (option !== 'skip' && !Number.isInteger(option))) {
        return invalid('questionId and option (an integer or "skip") are required');
      }
      // A connected client may only skip; an option number could be an approval.
      if (option !== 'skip') {
        return refused({
          code: OWNER_SURFACE_REQUIRED,
          message:
            'a connected client can only skip a question; pick an option on the web, in the terminal or on an owner card',
        });
      }
      const r = await port.answer(questionId, 'skip');
      return r.ok ? { result: { kind: r.kind } } : refused(r);
    }
    case 'missions/pause': {
      if (id === undefined) return invalid('missionId is required');
      const r = await port.pause(id, str(p.reason));
      return r.ok ? { result: { id, state: r.state } } : refused(r);
    }
    // MSN-001: resume and undo are owner-surface verbs. Pinned by `__tests__/missions-rpc.test.ts`.
    case 'missions/resume':
    case 'missions/undo':
      return refused({
        code: OWNER_SURFACE_REQUIRED,
        message:
          'resuming a mission and undoing an action are made on the web, in the terminal or on an owner card',
      });
    case 'missions/create': {
      const yaml = str(p.charterYaml);
      if (yaml === undefined || yaml.length > 20_000) {
        return invalid('charterYaml must be YAML text up to 20000 characters');
      }
      const r = await port.createDraft(yaml);
      return r.ok ? { result: { id: r.id, state: r.state, draft: true } } : refused(r);
    }
    default:
      return null;
  }
}
