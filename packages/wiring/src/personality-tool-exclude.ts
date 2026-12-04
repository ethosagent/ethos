import { decisionToolEnabled, type ResolvedDecisionsConfig } from '@ethosagent/config';
import { INITIATIVE_CHAT_TOOLS } from '@ethosagent/initiative-runner';
import { PROPOSE_SELF_AMENDMENT_TOOL } from '@ethosagent/tools-personality-design';
import { SANDBOX_INSPECT_TOOL } from '@ethosagent/tools-sandbox';
import { WORLD_TOOL_NAMES } from '@ethosagent/tools-world';
import type { PersonalityConfig } from '@ethosagent/types';
import type { InitiativeEnablement } from './initiatives';

/** Chat-registry recall tools; they also belong to the run class, so they are not in INITIATIVE_CHAT_TOOLS. */
const INITIATIVE_CHAT_RECALL_TOOLS = ['initiative_list', 'initiative_search', 'initiative_get'];

/**
 * The loop's per-personality tool exclusion (`AgentLoopConfig.personalityToolExclude`).
 * Depends only on the personality, so tool definitions stay byte-stable per
 * personality. Always defined (plan personality-memory-boundary G2): it is the
 * union of
 *   - plan decision-tool D6/D13 — `decide` is visible only to a personality
 *     that picked the operator's decision model (`decisionToolEnabled`,
 *     @ethosagent/config); with no `decisions.*` there is no `decide` to hide;
 *   - `propose_self_amendment` is visible only to a personality whose toolset
 *     lists it. A personality with an undeclared toolset sees every other
 *     registered tool, so without this its tool list — and its cached prompt
 *     prefix — would change the day the tool was registered. The execute-time
 *     gate is the same list (`executeParallel`'s `excludeTools`). Pinned by
 *     packages/wiring/src/__tests__/amendment-exclude.test.ts;
 *   - plan 08 Task 1.5.2 — `sandbox_inspect` is visible only to a personality whose toolset lists
 *     it. Pinned by packages/wiring/src/__tests__/sandbox-inspect.test.ts;
 *   - plan laptop-tool-node D18 — with `nodes.enabled`, the `node_*` tools are visible only to a
 *     personality whose toolset lists them (`opts.nodeTools`). Pinned by
 *     packages/wiring/src/__tests__/compose-tools-node.test.ts;
 *   - plan world-model S1 — with `world.enabled`, the `world_*` tools are visible only to a
 *     personality whose toolset lists them (`opts.worldTools`). Pinned by
 *     packages/wiring/src/__tests__/worlds-wiring.test.ts.
 */
export function buildPersonalityToolExclude(
  decisions: Pick<ResolvedDecisionsConfig, 'provider'> | undefined,
  opts?: {
    nodeTools?: readonly string[];
    initiatives?: Pick<InitiativeEnablement, 'isEnabled'>;
    worldTools?: boolean;
  },
): (person: PersonalityConfig) => string[] {
  return (person) => [
    ...(decisions && !decisionToolEnabled(person.decisions, decisions) ? ['decide'] : []),
    ...(person.toolset?.includes(PROPOSE_SELF_AMENDMENT_TOOL) ? [] : [PROPOSE_SELF_AMENDMENT_TOOL]),
    ...(person.toolset?.includes(SANDBOX_INSPECT_TOOL) ? [] : [SANDBOX_INSPECT_TOOL]),
    ...(opts?.nodeTools ?? []).filter((n) => !person.toolset?.includes(n)),
    ...(opts?.initiatives && !opts.initiatives.isEnabled(person.id)
      ? [...INITIATIVE_CHAT_TOOLS, ...INITIATIVE_CHAT_RECALL_TOOLS]
      : []),
    ...(opts?.worldTools ? WORLD_TOOL_NAMES.filter((n) => !person.toolset?.includes(n)) : []),
  ];
}
