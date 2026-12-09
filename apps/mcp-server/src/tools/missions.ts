import type { MissionsClientPort } from '../missions-port';

// MCP mission tools (plan missions Task 5.5): read, answer, pause, resume, undo. `mission_create`
// returns a draft. `mission_widen` exists only to be refused.
//
// Guarantees and their enforcers:
// - "A widen call is refused with `owner_surface_required` and reaches nothing": `callMissionTool`
//   answers it before touching the port, and `MissionsClientPort` has no widen method. Pinned by
//   `__tests__/missions-tools.test.ts` ("widen is refused").
// - "A connected agent can never approve": `mission_answer` accepts only `skip`; any option number
//   is refused with `owner_surface_required` before the port (a prompt-injected agent could
//   otherwise pick "Allow once"). Pinned by `__tests__/missions-tools.test.ts` ("a numeric option
//   ... is refused"); the port refuses it too (`__tests__/missions-port.test.ts`).
// - "A connected agent can never resume a mission or undo an action": `mission_resume` and
//   `mission_undo` are refused with `owner_surface_required` before the port (MSN-001). Pinned by
//   `__tests__/missions-tools.test.ts`; the port refuses them too (`__tests__/missions-port.test.ts`).
// - "Status text is `renderMissionStatus`'s": rows come from `MissionsClientPort`, whose host binds
//   `missionStatusOf` (see ../missions-port.ts).

export const OWNER_SURFACE_REQUIRED = 'owner_surface_required';
const MCP_ANSWER_REFUSAL =
  'a connected client can only skip a question; pick an option on the web, in the terminal or on an owner card';

const MCP_OWNER_VERB_REFUSAL =
  'resuming a mission and undoing an action are made on the web, in the terminal or on an owner card, not from a connected client';

const MISSION_ID = { type: 'string', description: 'The mission id' };

export const missionToolDefs = [
  {
    name: 'mission_read',
    description:
      'Read missions. With mission_id: that mission and its open questions. Without: every mission, one status sentence each.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        mission_id: { type: 'string', description: 'The mission id (optional)' },
        personality_id: { type: 'string', description: 'Only this personality (optional)' },
      },
    },
  },
  {
    name: 'mission_answer',
    description:
      'Skip one open mission question. Choosing an option is made by the owner on the web, in the terminal or on a card.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        question_id: { type: 'string' },
        option: { type: 'string', description: '"skip" (any option number is refused)' },
      },
      required: ['question_id', 'option'],
    },
  },
  {
    name: 'mission_pause',
    description: 'Pause a mission.',
    inputSchema: {
      type: 'object' as const,
      properties: { mission_id: MISSION_ID, reason: { type: 'string' } },
      required: ['mission_id'],
    },
  },
  {
    name: 'mission_resume',
    description:
      'Refused with owner_surface_required: a mission is resumed by the owner on the web, in the terminal or on a card.',
    inputSchema: {
      type: 'object' as const,
      properties: { mission_id: MISSION_ID },
      required: ['mission_id'],
    },
  },
  {
    name: 'mission_undo',
    description:
      'Refused with owner_surface_required: an action is undone by the owner on the web, in the terminal or on a card.',
    inputSchema: {
      type: 'object' as const,
      properties: { action_id: { type: 'string' } },
      required: ['action_id'],
    },
  },
  {
    name: 'mission_create',
    description:
      'Draft a mission from a charter (YAML). It is saved as a draft only; the owner confirms it on the web, in the terminal or on a card.',
    inputSchema: {
      type: 'object' as const,
      properties: { charter_yaml: { type: 'string', description: 'The whole charter, as YAML' } },
      required: ['charter_yaml'],
    },
  },
  {
    name: 'mission_widen',
    description:
      'Not available here: widening what a mission may do is made on the web, in the terminal or by an owner tap.',
    inputSchema: {
      type: 'object' as const,
      properties: { mission_id: MISSION_ID },
      required: ['mission_id'],
    },
  },
] as const;

export const MISSION_TOOL_NAMES: ReadonlySet<string> = new Set(missionToolDefs.map((d) => d.name));

// A `type`, not an interface: the MCP SDK's handler result needs an index signature.
export type ToolText = {
  content: Array<{ type: 'text'; text: string }>;
  isError?: true;
};

const ok = (value: unknown): ToolText => ({
  content: [{ type: 'text', text: JSON.stringify(value, null, 2) }],
});
const fail = (code: string, message: string): ToolText => ({
  content: [{ type: 'text', text: `${code}: ${message}` }],
  isError: true,
});

const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);

export async function callMissionTool(
  port: MissionsClientPort,
  name: string,
  args: Record<string, unknown>,
): Promise<ToolText> {
  if (name === 'mission_widen') {
    return fail(
      OWNER_SURFACE_REQUIRED,
      'widening a mission is made on the web, in the terminal or by an owner tap, not from here',
    );
  }
  const missionId = str(args.mission_id);
  switch (name) {
    case 'mission_read': {
      if (missionId !== undefined) {
        const m = await port.get(missionId);
        return m === null
          ? fail('mission_not_found', `mission "${missionId}" does not exist`)
          : ok(m);
      }
      return ok(await port.list(str(args.personality_id)));
    }
    case 'mission_answer': {
      const questionId = str(args.question_id);
      const raw = args.option;
      // Strict: an integer, a digit string, or "skip". `Number('')`, `Number(null)`, `Number(true)`
      // and `Number([])` are all valid numbers, so a loose parse would turn them into option 0.
      const option =
        raw === 'skip'
          ? 'skip'
          : typeof raw === 'number' && Number.isInteger(raw)
            ? raw
            : typeof raw === 'string' && /^\d+$/.test(raw)
              ? Number(raw)
              : undefined;
      if (questionId === undefined || option === undefined) {
        return fail('input_invalid', 'question_id and option (a number or "skip") are required');
      }
      // Pinned by `__tests__/missions-tools.test.ts` ("a numeric option ... is refused").
      if (option !== 'skip') return fail(OWNER_SURFACE_REQUIRED, MCP_ANSWER_REFUSAL);
      const r = await port.answer(questionId, option);
      return r.ok ? ok({ kind: r.kind }) : fail(r.code, r.message);
    }
    case 'mission_pause': {
      if (missionId === undefined) return fail('input_invalid', 'mission_id is required');
      const r = await port.pause(missionId, str(args.reason));
      return r.ok ? ok({ id: missionId, state: r.state }) : fail(r.code, r.message);
    }
    // MSN-001: resume releases the owner's brake and undo reverts an effect; a connected agent is
    // not the owner. Pinned by `__tests__/missions-tools.test.ts` ("is refused owner_surface_required").
    case 'mission_resume':
    case 'mission_undo':
      return fail(OWNER_SURFACE_REQUIRED, MCP_OWNER_VERB_REFUSAL);
    case 'mission_create': {
      const yaml = str(args.charter_yaml);
      if (yaml === undefined || yaml.length > 20_000) {
        return fail('input_invalid', 'charter_yaml must be YAML text up to 20000 characters');
      }
      const r = await port.createDraft(yaml);
      return r.ok
        ? ok({
            id: r.id,
            state: r.state,
            note: 'Draft only. The owner confirms it before it starts.',
          })
        : fail(r.code, r.message);
    }
    default:
      return fail('unknown_tool', name);
  }
}
