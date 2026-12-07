import type { MissionActor, Tool, ToolContext, ToolResult } from '@ethosagent/types';

/**
 * `mission_define`: draft a mission charter from chat (plan D16, "Create from chat drafts through
 * `mission_define` and stays a draft until the owner confirms").
 *
 * Guarantees and their enforcers:
 * - "A chat draft never activates and never widens": this tool can only call `charters.save` with
 *   `{ yaml, actor }`. It has no way to set `confirmWiden`, `confirmReassign` or
 *   `expectedCharterSha256`, and `MissionCharterPort` has no activate method. Pinned by
 *   `__tests__/mission-define.test.ts`, "saves a draft, passes the actor through, never sets a
 *   confirm flag, never activates".
 * - "A widening, a level raise or yolo from chat needs the owner": enforced by
 *   `MissionCharterService.save` (`isOwnerActor`, extensions/mission-runner/src/charter-service.ts;
 *   `charter-widening-owner.test.ts`), not here. The refusal codes are answered "needs owner
 *   confirmation" and nothing is claimed saved (`it.each` "is answered needs owner confirmation").
 * - "A draft does not tick": a draft is not an active mission (`MissionStateMachine`); this tool never
 *   transitions state.
 * Limitation: the `actor` is whatever `resolveActor` returns. Wiring MUST resolve a chat (non-owner)
 * actor; an owner actor here would let a model-driven call widen. No test in this package can pin
 * the wiring.
 */

/** The slice of `MissionCharterService.save` this tool uses; the real service satisfies it structurally. */
export interface MissionCharterPort {
  save(input: {
    yaml: string;
    actor: { id: MissionActor };
  }): Promise<
    | { ok: true; created: boolean; mission: { id: string; title?: string; state: string } }
    | { ok: false; code: string; message: string }
  >;
}

export interface MissionDefineDeps {
  charters: MissionCharterPort;
  /** The actor of this chat call (a non-owner), or `null` when it is not a chat surface. */
  resolveActor(ctx: ToolContext): MissionActor | null | Promise<MissionActor | null>;
}

const MAX_YAML = 20_000;
const NEEDS_OWNER = new Set([
  'widening_requires_owner',
  'widening_needs_confirmation',
  'owner_required',
  'reassign_needs_confirmation',
  'expected_sha_required',
]);

export function createMissionDefineTool(deps: MissionDefineDeps): Tool<{ charter_yaml?: unknown }> {
  return {
    name: 'mission_define',
    description:
      'Draft a mission from the conversation. Pass the full charter as YAML. It is saved as a draft only: ' +
      'nothing starts until the owner confirms it, and a change that gives the mission more power ' +
      '(a higher level, more access, yolo mode) needs the owner to confirm it.',
    toolset: 'missions',
    maxResultChars: 2_000,
    capabilities: {},
    schema: {
      type: 'object',
      required: ['charter_yaml'],
      properties: {
        charter_yaml: { type: 'string', description: 'The whole charter, as YAML' },
      },
    },
    async execute(args, ctx): Promise<ToolResult> {
      const yaml = args.charter_yaml;
      if (typeof yaml !== 'string' || yaml.trim().length === 0 || yaml.length > MAX_YAML) {
        return {
          ok: false,
          code: 'input_invalid',
          error: 'charter_yaml must be YAML text up to 20000 characters',
          field: 'charter_yaml',
        };
      }
      const actor = await deps.resolveActor(ctx);
      if (actor === null) return { ok: false, code: 'not_available', error: 'not a chat session' };
      const out = await deps.charters.save({ yaml, actor: { id: actor } });
      if (!out.ok) {
        if (NEEDS_OWNER.has(out.code)) {
          return {
            ok: false,
            code: 'not_available',
            error: 'needs owner confirmation: the owner has to make this change themselves',
          };
        }
        return { ok: false, code: 'input_invalid', error: `${out.code}: ${out.message}` };
      }
      const name = out.mission.title ?? out.mission.id;
      return {
        ok: true,
        value:
          out.mission.state === 'draft'
            ? `Draft saved: ${name}. It has not started; the owner confirms it first.`
            : `Change saved to ${name}.`,
        structured: { id: out.mission.id, state: out.mission.state },
      };
    },
  };
}
