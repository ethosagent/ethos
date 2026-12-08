import type { MissionCharter } from '@ethosagent/types';
import { BUILTIN_CODING_AGENT } from '../act/posture';
import { goalCapUsd, workspaceNetworkOf } from '../charter';
import { NETWORK_RESTRICTION_TEXT, type NetworkRestriction } from '../preflight';

/**
 * The "Runs on" line of a mission (plan missions DT27, "The mission page shows what it runs on"):
 * model and provider from the owning personality (DT25), sandbox provider and coding agent from the
 * charter or, failing that, the machine default (DT24), judge from `goals.verifier.judge.models`.
 * Nothing here is invented: every value comes through a port that reads the personality or the
 * config, and a value no port can name says so ("none", "unknown").
 *
 * The line is for the detail view and `ethos missions show` (the same function, CLI parity); the
 * default status sentence never carries it. Enforcers: this file's `resolveMissionRuntime`; tests:
 * `__tests__/mission-runtime-view.test.ts` (values and wording), `apps/ethos/src/commands/__tests__/
 * missions-cli.test.ts` ("show prints the Runs on line") and `apps/web-api/src/__tests__/routes/
 * missions-rpc.test.ts` ("get returns the Runs on view"). The status sentence's side of the rule
 * (`renderMissionStatus` never says ACP or sandbox) lands with Task 1.10, `mission-status-copy.test.ts`.
 */

/** What a missing judge reads as: the owner sees why a rubric item lands on them. */
export const JUDGE_NONE_TEXT = 'none — rubric items go to you';

/** The coding agent a charter without `workspace.coding_agent` uses (DT24). */
const DEFAULT_CODING_AGENT = 'claude';

export interface MissionRuntimePersonality {
  id: string;
  name: string;
  /** The personality's own model; absent means it inherits the machine default. */
  model?: string | undefined;
  provider?: string | undefined;
}

export interface MissionRuntimePorts {
  personality(id: string): MissionRuntimePersonality | undefined;
  /** The machine's configured model and provider, used when the personality declares none. */
  machineModel(): Promise<{ model: string; provider: string } | undefined>;
  /** `execution.sandbox.provider`. */
  defaultSandboxProvider(): Promise<string | undefined>;
  /** The cross-family judge the verifier would pick for this personality, or null. */
  judge(personalityId: string): Promise<{ alias: string; family: string } | null>;
  /** What closes a docker box's network whatever the charter says (G-MSN-WSNET); absent or `undefined` for nothing. */
  networkRestriction?(personalityId: string): Promise<NetworkRestriction | undefined>;
}

export interface MissionRuntimeView {
  /** Null when the personality is not installed. `inherited`: the personality declares no model of its own. */
  model: { model: string; provider: string | null; from: string; inherited: boolean } | null;
  sandbox: { provider: string | null; source: 'charter' | 'machine default' | 'none' };
  codingAgent: { name: string; source: 'charter' | 'machine default' };
  judge: { alias: string; family: string } | null;
  /** The charter's `grant.git.remote`: where the mission's code lands. Null when there is no git grant. */
  codeAt: string | null;
  /** The charter's `workspace.folder`, as written: the host folder the box mounts, live (G-MSN-WSFOLDER). Null when unset. */
  codeFolder: string | null;
  /** The docker box's network and whether the charter said so (G-MSN-WSNET); null for any other provider. */
  network: {
    value: 'none' | 'open';
    source: 'charter' | 'default';
    /** Set when the charter's `open` is closed by the egress ceiling or the personality policy (explicit restrictions win). */
    restrictedBy?: NetworkRestriction;
  } | null;
  /** What one goal may spend (`goalCapUsd`) and whether the charter set it; null (or absent) with no spend grant. */
  goalCap?: { usd: number; source: 'charter' | 'default' } | null;
  /** "Model: <model> (from <personality>) · Sandbox: <provider> · Coding agent: <name> · Judge: <alias> (<family>)", then " · Code: <folder> (live)" with a workspace folder, else " · Code: <remote> (clone it to see the code)" with a git grant */
  line: string;
}

export function renderRunsOnLine(
  view: Omit<MissionRuntimeView, 'line'>,
  personalityId = '',
): string {
  const model =
    view.model === null
      ? `unknown (personality "${personalityId}" is not installed)`
      : `${view.model.model} (from ${view.model.from}${view.model.inherited ? ', the machine default' : ''})`;
  const judge =
    view.judge === null ? JUDGE_NONE_TEXT : `${view.judge.alias} (${view.judge.family})`;
  return [
    `Model: ${model}`,
    `Sandbox: ${view.sandbox.provider ?? 'none'}`,
    `Coding agent: ${view.codingAgent.name}${view.codingAgent.name === BUILTIN_CODING_AGENT ? ' (built-in, runs as an Ethos turn)' : ''}`,
    `Judge: ${judge}`,
    ...(view.codeFolder !== null && view.codeFolder !== undefined
      ? [`Code: ${view.codeFolder} (live)`]
      : view.codeAt === null
        ? []
        : [`Code: ${view.codeAt} (clone it to see the code)`]),
    ...(view.goalCap === null || view.goalCap === undefined
      ? []
      : [
          `Goal cap: $${view.goalCap.usd}${view.goalCap.source === 'default' ? ' (default; set `grant.spend.usd_per_goal`)' : ''}`,
        ]),
    ...(view.network === null || view.network === undefined
      ? []
      : [
          `Network: ${view.network.value}${
            view.network.restrictedBy !== undefined
              ? ` (restricted by ${NETWORK_RESTRICTION_TEXT[view.network.restrictedBy].who})`
              : view.network.source === 'default'
                ? ' (default)'
                : ''
          }`,
        ]),
  ].join(' · ');
}

/**
 * Resolves the line live (no cache: a config edit shows on the next call). Only
 * `charter.workspace` is read from the charter; model and provider are never taken from it (DT25).
 */
export async function resolveMissionRuntime(
  ports: MissionRuntimePorts,
  input: {
    personalityId: string;
    charter: (Pick<MissionCharter, 'workspace'> & Partial<Pick<MissionCharter, 'grant'>>) | null;
  },
): Promise<MissionRuntimeView> {
  const personality = ports.personality(input.personalityId);
  const machine = await ports.machineModel();
  let model: MissionRuntimeView['model'] = null;
  if (personality !== undefined) {
    const own = personality.model?.trim();
    if (own) {
      model = {
        model: own,
        provider: personality.provider ?? machine?.provider ?? null,
        from: personality.name,
        inherited: false,
      };
    } else if (machine !== undefined) {
      model = {
        model: machine.model,
        // No model of its own: resolution lands on the machine default, whose registry entry
        // decides the provider; a `provider:` left on the personality is not consulted.
        provider: machine.provider,
        from: personality.name,
        inherited: true,
      };
    }
  }

  const workspace = input.charter?.workspace;
  const machineSandbox = await ports.defaultSandboxProvider();
  const sandbox: MissionRuntimeView['sandbox'] = workspace?.provider
    ? { provider: workspace.provider, source: 'charter' }
    : machineSandbox
      ? { provider: machineSandbox, source: 'machine default' }
      : { provider: null, source: 'none' };
  const codingAgent: MissionRuntimeView['codingAgent'] = workspace?.coding_agent
    ? { name: workspace.coding_agent, source: 'charter' }
    : { name: DEFAULT_CODING_AGENT, source: 'machine default' };
  const judge = personality === undefined ? null : await ports.judge(personality.id);

  const codeAt = input.charter?.grant?.git?.remote ?? null;
  const codeFolder = workspace?.folder ?? null;
  // `workspace.network` governs only the docker box, so no other provider shows a network.
  const charterNetwork = workspaceNetworkOf({ workspace });
  const restrictedBy =
    sandbox.provider === 'docker' && charterNetwork === 'open'
      ? await ports.networkRestriction?.(input.personalityId).catch(() => undefined)
      : undefined;
  const network: MissionRuntimeView['network'] =
    sandbox.provider === 'docker'
      ? {
          value: restrictedBy === undefined ? charterNetwork : 'none',
          source: workspace?.network === undefined ? 'default' : 'charter',
          ...(restrictedBy !== undefined ? { restrictedBy } : {}),
        }
      : null;
  const spend = input.charter?.grant?.spend;
  const goalCap: MissionRuntimeView['goalCap'] =
    spend === undefined
      ? null
      : {
          usd: goalCapUsd(input.charter?.grant),
          source: spend.usd_per_goal === undefined ? 'default' : 'charter',
        };
  const parts = { model, sandbox, codingAgent, judge, codeAt, codeFolder, network, goalCap };
  return { ...parts, line: renderRunsOnLine(parts, input.personalityId) };
}
