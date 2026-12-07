import type {
  MissionActor,
  MissionToolEffect,
  Tool,
  ToolContext,
  ToolResult,
} from '@ethosagent/types';
import { normalizeComposePath } from './compose-path';
import { type DeployActionRow, liveDeployConfig, staleDeploy } from './deploy-ledger';
import {
  artifactIdOf,
  type ComposeConfigExec,
  type DeployWorkspace,
  type DockerHostExec,
  type ImageRef,
  type LocalEnv,
  MAX_RECIPE_CONFIG_BYTES,
  parseLocalRecipe,
  previousImages,
  restoreLocal,
  type StepResult,
  upLocal,
  vetCompose,
} from './deploy-local';
import type { MissionCallRef } from './git';
import { asRecord, inputInvalid, missionActor } from './shared';

export type { DeployActionRow } from './deploy-ledger';
export type {
  ComposeConfigExec,
  DeployWorkspace,
  DockerExecOptions,
  DockerExecResult,
  DockerHostExec,
  ImageRef,
} from './deploy-local';

/**
 * `deploy` and `rollback` (plan Task 3.2, level 3): ship the mission's work to a granted target and
 * take it back.
 *
 * Guarantees and their enforcers:
 * - "Nothing deploys below level 3": the grant gate refuses `deploy` and `rollback` as `above_level`
 *   before the call runs (`LEVEL_ACTION_CLASSES`, act/grant-gate.ts); each tool re-checks
 *   `deps.levelOf` first, so a call that skipped the gate records and runs nothing. Pinned by
 *   deploy.test.ts, "is refused at level 2", and mission-runner `deploy-gate.test.ts`.
 * - "Only a granted target": the gate matches `DEPLOY_META` / `ROLLBACK_META` targets
 *   (`deploy:vercel:<project>`, `deploy:local:<port>:<compose>`) against `grant.deploy`
 *   (`grantCovers`, act/grant-gate.ts; mission-runner `deploy-gate.test.ts`). A malformed target is
 *   refused by the meta (`deploy_target_unreadable`) and by the tool (`input_invalid`).
 * - "Recorded before it happens, with the previous artifact id": `ledger.run` writes the intent row
 *   (class `deploy`, reversible) whose undo recipe holds `previousArtifactId` (and, for `local`, the
 *   image ids it replaces) BEFORE the effect runs; the previous artifact is read first, read-only.
 *   Pinned by "records the intent BEFORE the effect and the previous artifact id" and "records the
 *   intent before `up` runs" (deploy-local.test.ts).
 * - "A rollback is its own ledger action": `performRollback` records a `rollback` row with
 *   `parentActionId` = the deploy row, then restores; the deploy row stays as it was. Pinned by "a
 *   forced bad deploy is rolled back by a NEW ledger action whose parent is the deploy".
 * - "A bad deploy rolls back by itself, when a canary port is given": after a done deploy,
 *   `deps.canary` is called and its `rollback` callback is `performRollback`. Pinned by
 *   deploy.test.ts "automatic rollback"; the canary itself (mission-runner `watchCanary`,
 *   act/ship.ts) is pinned by mission-runner ship.test.ts.
 * - "Only the newest deploy of a target is rolled back or undone, and only once": `staleDeploy`
 *   answers `already_rolled_back` when the deploy row has a done `rollback` or `undo` child and
 *   `not_latest_deploy` when a newer done deploy of the same target has not been reversed;
 *   `performRollback` (the tool and the canary) and `createDeployUndoPort` call it before anything
 *   runs. Pinned by deploy.test.ts "newest deploy only".
 * - "Each deploy and rollback has its own budget hold": `deps.budget.reserve` is called once per
 *   recorded action and its id goes on the row (`reservationId`), so `MissionActionLedger.settle`
 *   spends or releases it; a refused hold records nothing ("one budget hold each").
 * - "A remote target needs a credential": with no `deps.remote` port the call answers
 *   `no_deploy_credential` and records nothing ("answers no_deploy_credential").
 * - "The local target publishes one port and escapes nothing": `vetCompose` (deploy-local.ts) and
 *   `checkResolvedCompose` (compose-check.ts); pinned by compose-check.test.ts.
 * Limitation: not bound in production yet: the canary (`deps.canary`), the deploy undo port
 *   (`createDeployUndoPort`), `deps.composeConfigExec` (in the box), `deps.dockerHostExec` (outside
 *   it; the binding contract is the header of deploy-local.ts), `deps.readFile`, `deps.realpath`
 *   and `deps.workspaceOf`.
 *   No remote provider is bound (`deps.remote`), so a `vercel` target answers `no_deploy_credential`.
 *   The `local` workspace and docker ports are bound for a `docker` sandbox provider
 *   (`bindLocalDeployPorts`, packages/wiring/src/mission-docker-host.ts); both tools are on a
 *   mission goal's toolset (`MISSION_GOAL_TOOLS`) and `MISSION_TOOL_META` classifies them.
 * Limitation: the `deploy` call blocks until the canary port answers, which for `watchCanary` is the
 *   whole canary window. Only a final 2xx answer is healthy there (a 3xx fails) and one probe may
 *   take 5 seconds at most (`probeHealth`, act/ship.ts).
 * Limitation: a rollback made with the `rollback` tool or by the canary leaves the deploy row
 *   `done`: the ledger has no public call that marks a row rolled back, so the done `rollback` child
 *   is the mark. An undo of an older or already rolled back deploy is refused by the undo port, which
 *   the ledger records as a failed undo row; a refusal that ran nothing carries `attempted: false`, so
 *   the deploy row stays `done` and can still be rolled back (mission-deploy-undo.test.ts).
 * Limitation: the budget hold records $0. A cap cannot refuse a zero-cost hold, and the global
 *   ceiling check is skipped at $0 (`reserve`, mission-store reservations.ts), so the hold bounds
 *   nothing today; it puts a reservation id on the ledger row.
 * Limitation: a hold taken for a call the ledger then answers `skip` or `in_flight` for is left to
 *   expire (its ttl), not released.
 */

const MIN_LEVEL = 3;
const HOLD_TTL_MS = 15 * 60 * 1000;
/** A deploy has no metered cost today. See the header: a $0 hold cannot be refused by a cap. */
const HOLD_USD = 0;
const VERCEL_PROJECT = /^[A-Za-z0-9._-]{1,100}$/;

type Target =
  | { kind: 'local'; compose: string; port: number; target: string }
  | { kind: 'vercel'; project: string; target: string };
type TargetRead = { ok: true; t: Target } | { ok: false; field: string; error: string };

function readTarget(args: Record<string, unknown>): TargetRead {
  const bad = (field: string, error: string): TargetRead => ({ ok: false, field, error });
  if (args.target === 'local') {
    const compose = normalizeComposePath(args.compose);
    if (compose === null) {
      return bad('compose', 'compose must be a relative path inside the workspace');
    }
    const port = args.port;
    if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) {
      return bad('port', 'port must be an integer from 1 to 65535');
    }
    return {
      ok: true,
      t: { kind: 'local', compose, port, target: `deploy:local:${port}:${compose}` },
    };
  }
  if (args.target === 'vercel') {
    const p = args.project;
    if (typeof p !== 'string' || !VERCEL_PROJECT.test(p) || p === '.' || p === '..') {
      return bad('project', 'project must be a plain project name');
    }
    return { ok: true, t: { kind: 'vercel', project: p, target: `deploy:vercel:${p}` } };
  }
  return bad('target', 'target must be local or vercel');
}

const metaOf = (cls: 'deploy' | 'rollback'): MissionToolEffect => ({
  effect: 'class',
  classOf(args) {
    const r = readTarget(args);
    return r.ok ? { class: cls, target: r.t.target } : { refuse: 'deploy_target_unreadable' };
  },
});

/** The grant-gate declaration of `deploy` (level 3): class `deploy`, target `deploy:local:<port>:<compose>` or `deploy:vercel:<project>`. */
export const DEPLOY_META: MissionToolEffect = metaOf('deploy');
/** The grant-gate declaration of `rollback` (level 3): the same targets, class `rollback`. */
export const ROLLBACK_META: MissionToolEffect = metaOf('rollback');

/** What the undo of a deploy needs; stored as the ledger row's `undoRecipe` (ids and digests, no secret). */
export interface DeployRecipe {
  kind: 'local' | 'vercel';
  previousArtifactId: string | null;
  compose?: string;
  port?: number;
  project?: string;
  previousImages?: ImageRef[];
  /** local: this deploy's checked service -> image reference and checked config JSON. */
  images?: Record<string, string>;
  config?: string;
  /** local: the previous live deploy's checked config, which a rollback runs `up -f -` with. */
  previousConfig?: string | null;
}

export interface DeployRecordInput {
  missionId: string;
  actor: MissionActor;
  goalId?: string;
  toolName: 'deploy' | 'rollback';
  class: 'deploy' | 'rollback';
  target: string;
  reversible: boolean;
  undoRecipe?: DeployRecipe;
  idempotencyKey: string;
  parentActionId?: string;
  reservationId?: string;
}

/** The slice of `MissionActionLedger` these tools use; the real ledger and store satisfy it structurally. */
export interface DeployLedgerPort {
  run(
    input: DeployRecordInput,
    effect: () => Promise<{ state?: 'done' | 'failed'; result?: unknown }>,
  ): Promise<{ status: string; action: { id: string } }>;
  /** The mission's ledger rows, oldest first (`store.listActions` answers them that way). */
  actions(missionId: string): DeployActionRow[] | Promise<DeployActionRow[]>;
}

/** What a remote provider offers; production binds none (`no_deploy_credential`). */
export interface RemoteDeployPort {
  /** The artifact now live for `project`, or `null` when none. Read-only. */
  previousArtifact(project: string): Promise<string | null>;
  /** Deploys the mission's work; `null` when the provider rejects it. */
  deploy(project: string, missionId: string): Promise<{ artifactId: string } | null>;
  /** Makes `artifactId` live again. */
  redeploy(project: string, artifactId: string): Promise<boolean>;
}

/** `MissionBudget.reserve` satisfies it. */
export interface DeployBudgetPort {
  reserve(input: {
    missionId: string;
    actor: MissionActor;
    usd: number;
    ttlMs: number;
  }): Promise<{ ok: true; reservation: { id: string } } | { ok: false; code: string }>;
}

export type RollbackAnswer = { ok: boolean; actionId?: string; error?: string };
export type CanaryOutcome =
  | { outcome: 'healthy'; probes?: number }
  | { outcome: 'rolled_back'; reason: string; rollbackActionId?: string }
  | { outcome: 'rollback_failed'; reason: string; error: string };
/**
 * Watches a done deploy and rolls it back on a failed probe, through `input.rollback`, which records
 * the rollback as its own ledger action. `null`: this mission has no canary configured. Made to fit
 * mission-runner's `watchCanary` (act/ship.ts). Limitation: no production wiring binds it yet.
 */
export type CanaryPort = (input: {
  missionId: string;
  deployActionId: string;
  target: string;
  rollback(reason: string): Promise<RollbackAnswer>;
}) => Promise<CanaryOutcome | null>;

export interface DeployDeps {
  ledger: DeployLedgerPort;
  resolveMission(ctx: ToolContext): MissionCallRef | null | Promise<MissionCallRef | null>;
  levelOf(missionId: string): number | Promise<number>;
  /** `docker compose ... config` INSIDE the box, no daemon access, argv only. */
  composeConfigExec: ComposeConfigExec;
  /** `up`, `ps`, `down`, `inspect`, `tag` OUTSIDE the box (binding contract: deploy-local.ts). */
  dockerHostExec: DockerHostExec;
  /**
   * `false`: `dockerHostExec` is a stand-in (production has no host docker binding), so a `local`
   * target is refused `no_docker_host` before anything is read or recorded. Absent means bound.
   */
  dockerHostBound?: boolean;
  /** The mission's workspace in the box; `null` when there is none. */
  workspaceOf(w: {
    missionId: string;
    goalId?: string;
    ctx?: ToolContext;
  }): DeployWorkspace | null | Promise<DeployWorkspace | null>;
  /** The text of a file in the box, or `null` when it cannot be read. */
  readFile(path: string, ws: DeployWorkspace): Promise<string | null>;
  /** The path in the box with every symlink resolved, or `null` when it does not exist. */
  realpath(path: string, ws: DeployWorkspace): Promise<string | null>;
  /** A remote provider for `kind`, or `null`/absent: `no_deploy_credential`. */
  remote?(kind: 'vercel', missionId: string): RemoteDeployPort | null;
  budget?: DeployBudgetPort;
  canary?: CanaryPort;
}

const refusal = (error: string): ToolResult => ({ ok: false, code: 'not_available', error });
const execFailed = (error: string): ToolResult => ({ ok: false, code: 'execution_failed', error });

async function gate(
  deps: DeployDeps,
  ctx: ToolContext,
  tool: string,
): Promise<{ mission: MissionCallRef } | ToolResult> {
  const mission = await deps.resolveMission(ctx);
  if (mission === null) return refusal('not a mission session');
  let level: number;
  try {
    level = await deps.levelOf(mission.missionId);
  } catch {
    return refusal('above_level: the mission level is unknown');
  }
  return level < MIN_LEVEL
    ? refusal(`above_level: ${tool} needs mission level ${MIN_LEVEL}`)
    : { mission };
}

/** One hold for one recorded action: `{}` without a budget port, `{ id }` with one, a refusal when refused. */
async function hold(deps: DeployDeps, missionId: string): Promise<{ id?: string } | ToolResult> {
  if (deps.budget === undefined) return {};
  try {
    const r = await deps.budget.reserve({
      missionId,
      actor: missionActor(missionId),
      usd: HOLD_USD,
      ttlMs: HOLD_TTL_MS,
    });
    return r.ok ? { id: r.reservation.id } : refusal(`budget_refused: ${r.code}`);
  } catch {
    return refusal('budget_unavailable');
  }
}

const countOf = async (
  deps: DeployDeps,
  missionId: string,
  pick: (a: DeployActionRow) => boolean,
): Promise<number> => (await deps.ledger.actions(missionId)).filter(pick).length;

interface Prepared {
  recipe: DeployRecipe;
  run(): Promise<StepResult>;
}

/** Everything read-only that must succeed before the intent is written. */
async function prepare(
  deps: DeployDeps,
  mission: MissionCallRef,
  ctx: ToolContext,
  t: Target,
): Promise<Prepared | ToolResult> {
  if (t.kind === 'vercel') {
    const remote = deps.remote?.('vercel', mission.missionId) ?? null;
    if (remote === null) return refusal('no_deploy_credential');
    let previous: string | null;
    try {
      previous = await remote.previousArtifact(t.project);
    } catch {
      return execFailed('previous_artifact_unreadable');
    }
    return {
      recipe: { kind: 'vercel', project: t.project, previousArtifactId: previous },
      async run() {
        const r = await remote.deploy(t.project, mission.missionId);
        return r === null
          ? { ok: false, error: 'deploy_rejected' }
          : { ok: true, result: { artifactId: r.artifactId } };
      },
    };
  }
  if (deps.dockerHostBound === false) return refusal('no_docker_host');
  const ws = await deps.workspaceOf({
    missionId: mission.missionId,
    ...(mission.goalId !== undefined ? { goalId: mission.goalId } : {}),
    ctx,
  });
  if (ws === null) return execFailed('workspace_unknown');
  const env = localEnv(deps, ws, mission.missionId);
  const vet = await vetCompose(env, t.compose, t.port);
  if (!vet.ok) return refusal(vet.error);
  // The recipe carries this config (and the previous one) as JSON; a bigger one is not recordable.
  if (Buffer.byteLength(vet.checked.config) > MAX_RECIPE_CONFIG_BYTES) {
    return refusal('compose_refused: compose_too_large_for_recipe');
  }
  const images = await previousImages(env, vet.checked);
  if (images === null) return execFailed('previous_images_unreadable');
  let previousConfig: string | null = null;
  if (images.length > 0) {
    try {
      previousConfig = liveDeployConfig(await deps.ledger.actions(mission.missionId), t.target);
    } catch {
      return execFailed('ledger_unreadable');
    }
  }
  return {
    recipe: {
      kind: 'local',
      compose: t.compose,
      port: t.port,
      previousArtifactId: artifactIdOf(images),
      previousImages: images,
      images: vet.checked.images,
      config: vet.checked.config,
      previousConfig,
    },
    run: () => upLocal(env, vet.checked),
  };
}

const localEnv = (
  d: Pick<DeployDeps, 'composeConfigExec' | 'dockerHostExec' | 'readFile' | 'realpath'>,
  ws: DeployWorkspace,
  missionId: string,
): LocalEnv => ({
  composeConfigExec: d.composeConfigExec,
  dockerHostExec: d.dockerHostExec,
  readFile: d.readFile,
  realpath: d.realpath,
  ws,
  missionId,
});

type Outcome = { ok: true } | { ok: false; error: string };

/** Records and runs one `rollback` action whose parent is `deploy`; shared by the tool and the canary. */
async function performRollback(
  deps: DeployDeps,
  mission: MissionCallRef,
  ctx: ToolContext | undefined,
  t: Target,
  deploy: { id: string; recipe: unknown },
  reason: string,
): Promise<RollbackAnswer> {
  const r = asRecord(deploy.recipe);
  let rows: DeployActionRow[];
  try {
    rows = await deps.ledger.actions(mission.missionId);
  } catch {
    return { ok: false, error: 'ledger_unreadable' };
  }
  const stale = staleDeploy(rows, deploy.id, t.target);
  if (stale !== null) return { ok: false, error: stale };
  let step: () => Promise<StepResult>;
  if (t.kind === 'local') {
    const local = parseLocalRecipe(r);
    if (local === null || local.compose !== t.compose || local.port !== t.port) {
      return { ok: false, error: 'invalid_recipe' };
    }
    if (deps.dockerHostBound === false) return { ok: false, error: 'no_docker_host' };
    const ws = await deps.workspaceOf({
      missionId: mission.missionId,
      ...(mission.goalId !== undefined ? { goalId: mission.goalId } : {}),
      ...(ctx !== undefined ? { ctx } : {}),
    });
    if (ws === null) return { ok: false, error: 'workspace_unknown' };
    const env = localEnv(deps, ws, mission.missionId);
    step = () => restoreLocal(env, local);
  } else {
    const remote = deps.remote?.('vercel', mission.missionId) ?? null;
    if (remote === null) return { ok: false, error: 'no_deploy_credential' };
    const previous = r.previousArtifactId;
    if (r.kind !== 'vercel' || r.project !== t.project)
      return { ok: false, error: 'invalid_recipe' };
    if (typeof previous !== 'string' || previous === '') {
      return { ok: false, error: 'no_previous_artifact' };
    }
    step = async () =>
      (await remote.redeploy(t.project, previous))
        ? { ok: true, result: { redeployed: previous } }
        : { ok: false, error: 'redeploy_rejected' };
  }
  const held = await hold(deps, mission.missionId);
  if ('ok' in held) return { ok: false, error: held.ok ? 'budget_refused' : held.error };
  // One key per attempt that FAILED: a retry after a failed rollback gets the next key, two callers
  // at once share one, and a done rollback is refused above (`already_rolled_back`).
  const n = rows.filter(
    (a) => a.actionClass === 'rollback' && a.parentActionId === deploy.id && a.state === 'failed',
  ).length;
  let outcome: Outcome | null = null;
  try {
    const out = await deps.ledger.run(
      {
        missionId: mission.missionId,
        actor: missionActor(mission.missionId),
        ...(mission.goalId !== undefined ? { goalId: mission.goalId } : {}),
        toolName: 'rollback',
        class: 'rollback',
        target: t.target,
        reversible: false,
        parentActionId: deploy.id,
        ...(held.id !== undefined ? { reservationId: held.id } : {}),
        idempotencyKey: `${mission.missionId}:${mission.goalId ?? '-'}:rollback:${t.target}<-${deploy.id}#${n}`,
      },
      async () => {
        const s = await step();
        outcome = s.ok ? { ok: true } : { ok: false, error: s.error };
        return s.ok
          ? { result: { reason, ...asRecord(s.result) } }
          : { state: 'failed', result: { reason, error: s.error } };
      },
    );
    if (out.status !== 'ran') return { ok: false, error: `ledger_${out.status}` };
    const done = outcome as Outcome | null;
    return done?.ok === true
      ? { ok: true, actionId: out.action.id }
      : {
          ok: false,
          actionId: out.action.id,
          error: done?.ok === false ? done.error : 'rollback_failed',
        };
  } catch {
    // A fixed text: the thrown message (a ledger refusal, a store error) is not for the model.
    return { ok: false, error: 'rollback_not_recorded' };
  }
}

type DeployArgs = Record<string, unknown>;

const TARGET_PROPS = {
  target: { type: 'string', enum: ['local', 'vercel'], description: 'Where to deploy' },
  compose: {
    type: 'string',
    description: 'local: the compose file, relative to the workspace, e.g. docker-compose.yml',
  },
  port: { type: 'integer', description: 'local: the one host port the compose file may publish' },
  project: { type: 'string', description: 'vercel: the project name' },
} as const;

export function createDeployTool(deps: DeployDeps): Tool<DeployArgs> {
  return {
    name: 'deploy',
    description:
      "Deploy the mission's work to a granted target. Needs mission level 3. `local` runs `docker compose up -d` in the " +
      'sandbox for the granted compose file and port, which may be the only port the file publishes. The previous ' +
      'artifact is recorded first; a failed health probe inside the canary window rolls the deploy back by itself.',
    toolset: 'missions',
    maxResultChars: 2_000,
    capabilities: {},
    schema: { type: 'object', required: ['target'], properties: TARGET_PROPS },
    async execute(args, ctx) {
      const read = readTarget(args);
      if (!read.ok) return inputInvalid(read.error, read.field);
      const t = read.t;
      const gated = await gate(deps, ctx, 'deploy');
      if ('ok' in gated) return gated;
      const { mission } = gated;
      const prep = await prepare(deps, mission, ctx, t);
      if ('ok' in prep) return prep;
      const held = await hold(deps, mission.missionId);
      if ('ok' in held) return held;
      const n = await countOf(
        deps,
        mission.missionId,
        (a) => a.actionClass === 'deploy' && a.target === t.target,
      );

      let outcome: Outcome | null = null;
      let deployId = '';
      try {
        const out = await deps.ledger.run(
          {
            missionId: mission.missionId,
            actor: missionActor(mission.missionId),
            ...(mission.goalId !== undefined ? { goalId: mission.goalId } : {}),
            toolName: 'deploy',
            class: 'deploy',
            target: t.target,
            reversible: true,
            undoRecipe: prep.recipe,
            ...(held.id !== undefined ? { reservationId: held.id } : {}),
            idempotencyKey: `${mission.missionId}:${mission.goalId ?? '-'}:deploy:${t.target}#${n}`,
          },
          async () => {
            const r = await prep.run();
            outcome = r.ok ? { ok: true } : { ok: false, error: r.error };
            return r.ok
              ? { result: r.result ?? { target: t.target } }
              : { state: 'failed', result: { error: r.error } };
          },
        );
        if (out.status === 'skip') return { ok: true, value: `already deployed: ${t.target}` };
        if (out.status !== 'ran') return refusal(`ledger_${out.status}`);
        deployId = out.action.id;
      } catch {
        // A fixed text: the thrown message (a ledger refusal, a store error) is not for the model.
        return execFailed('deploy_not_recorded');
      }
      const done = outcome as Outcome | null;
      if (done?.ok !== true) {
        return execFailed(`deploy failed: ${done?.ok === false ? done.error : 'unknown'}`);
      }
      const previous = prep.recipe.previousArtifactId ?? 'none';
      if (deps.canary === undefined) {
        return {
          ok: true,
          value: `deployed ${t.target} (previous artifact ${previous}); no canary configured`,
        };
      }
      let watched: CanaryOutcome | null;
      try {
        watched = await deps.canary({
          missionId: mission.missionId,
          deployActionId: deployId,
          target: t.target,
          rollback: (reason) =>
            performRollback(deps, mission, ctx, t, { id: deployId, recipe: prep.recipe }, reason),
        });
      } catch {
        return execFailed('canary_unavailable: the deploy is live and was not watched');
      }
      return summarize(t.target, previous, watched);
    },
  };
}

function summarize(target: string, previous: string, w: CanaryOutcome | null): ToolResult {
  if (w === null) {
    return {
      ok: true,
      value: `deployed ${target} (previous artifact ${previous}); no canary configured`,
    };
  }
  if (w.outcome === 'healthy') {
    return {
      ok: true,
      value: `deployed ${target} (previous artifact ${previous}); canary healthy`,
    };
  }
  if (w.outcome === 'rolled_back') {
    return execFailed(`canary_failed (${w.reason}): deploy rolled_back to ${previous}`);
  }
  return execFailed(`canary_failed (${w.reason}): rollback_failed: ${w.error}`);
}

export function createRollbackTool(deps: DeployDeps): Tool<DeployArgs> {
  return {
    name: 'rollback',
    description:
      'Roll back a deploy this mission made: restores the artifact recorded before it. Needs mission level 3. ' +
      'The rollback is recorded as its own action, linked to the deploy.',
    toolset: 'missions',
    maxResultChars: 2_000,
    capabilities: {},
    schema: {
      type: 'object',
      required: ['target', 'deploy_action_id'],
      properties: {
        ...TARGET_PROPS,
        deploy_action_id: {
          type: 'string',
          description: 'The ledger id of the deploy to roll back',
        },
      },
    },
    async execute(args, ctx) {
      const read = readTarget(args);
      if (!read.ok) return inputInvalid(read.error, read.field);
      const id = args.deploy_action_id;
      if (typeof id !== 'string' || id === '' || id.length > 200) {
        return inputInvalid('deploy_action_id must be a ledger action id', 'deploy_action_id');
      }
      const t = read.t;
      const gated = await gate(deps, ctx, 'rollback');
      if ('ok' in gated) return gated;
      const { mission } = gated;
      const rows = await deps.ledger.actions(mission.missionId);
      const row = rows.find(
        (a) => a.id === id && a.missionId === mission.missionId && a.actionClass === 'deploy',
      );
      if (row === undefined) return refusal('deploy_not_found: this mission has no such deploy');
      if (row.state !== 'done') return refusal(`deploy_not_done: that deploy is ${row.state}`);
      if (row.target !== t.target)
        return refusal('target_mismatch: that deploy is of another target');
      let recipe: unknown = null;
      try {
        recipe = JSON.parse(row.undoRecipeJson ?? 'null');
      } catch {
        recipe = null;
      }
      const answer = await performRollback(
        deps,
        mission,
        ctx,
        t,
        { id: row.id, recipe },
        'requested',
      );
      if (answer.ok) return { ok: true, value: `rolled back ${t.target} (deploy ${row.id})` };
      if (answer.error === 'already_rolled_back') {
        return refusal('already_rolled_back: that deploy was already rolled back or undone');
      }
      if (answer.error === 'not_latest_deploy') {
        return refusal('not_latest_deploy: a newer deploy of that target is live; roll that back');
      }
      return execFailed(`rollback failed: ${answer.error ?? 'unknown'}`);
    },
  };
}

/** `attempted: false`: nothing that changes the target ran, so the ledger keeps the deploy `done`. */
export type DeployUndoResult = StepResult;

const notRun = (error: string): DeployUndoResult => ({ ok: false, error, attempted: false });

export interface DeployUndoDeps {
  composeConfigExec: ComposeConfigExec;
  dockerHostExec: DockerHostExec;
  dockerHostBound?: DeployDeps['dockerHostBound'];
  workspaceOf: DeployDeps['workspaceOf'];
  readFile: DeployDeps['readFile'];
  realpath: DeployDeps['realpath'];
  /** The mission's ledger rows, oldest first (`store.listActions`). */
  actions: DeployLedgerPort['actions'];
  remote?: DeployDeps['remote'];
}

/**
 * The `undoPorts.deploy` recipe runner for `MissionActionLedger`: `ledger.undo` records the `undo`
 * row (parent = the deploy) and calls this, which restores what the deploy recorded. It refuses a
 * deploy that is not the newest live one of its target or was already rolled back (`staleDeploy`).
 * The recipe is parsed JSON from the store, so it is re-validated (`parseLocalRecipe`), and a local
 * restore resolves and checks the compose file again before it runs anything. Pinned by
 * deploy-local.test.ts "deploy undo port" and packages/wiring `mission-deploy-undo.test.ts`, which
 * drives the real `MissionActionLedger.undo`. Limitation: no production wiring passes it to the
 * ledger yet.
 */
export function createDeployUndoPort(
  d: DeployUndoDeps,
): (recipe: unknown, action: unknown) => Promise<DeployUndoResult> {
  return async (recipe, action) => {
    const a = asRecord(action);
    const missionId = typeof a.missionId === 'string' ? a.missionId : '';
    const goalId = typeof a.goalId === 'string' ? a.goalId : undefined;
    const r = asRecord(recipe);
    if (missionId === '' || typeof a.id !== 'string' || typeof a.target !== 'string') {
      return notRun('invalid_recipe');
    }
    let rows: DeployActionRow[];
    try {
      rows = await d.actions(missionId);
    } catch {
      return notRun('ledger_unreadable');
    }
    const stale = staleDeploy(rows, a.id, a.target);
    if (stale !== null) return notRun(stale);
    if (r.kind === 'local') {
      if (d.dockerHostBound === false) return notRun('no_docker_host');
      const local = parseLocalRecipe(r);
      if (local === null || `deploy:local:${local.port}:${local.compose}` !== a.target) {
        return notRun('invalid_recipe');
      }
      const ws = await d.workspaceOf({ missionId, ...(goalId !== undefined ? { goalId } : {}) });
      if (ws === null) return notRun('workspace_unknown');
      return restoreLocal(localEnv(d, ws, missionId), local);
    }
    if (r.kind === 'vercel' && typeof r.project === 'string' && VERCEL_PROJECT.test(r.project)) {
      const remote = d.remote?.('vercel', missionId) ?? null;
      if (remote === null) return notRun('no_deploy_credential');
      if (typeof r.previousArtifactId !== 'string' || r.previousArtifactId === '') {
        return notRun('no_previous_artifact');
      }
      return (await remote.redeploy(r.project, r.previousArtifactId))
        ? { ok: true, result: { redeployed: r.previousArtifactId } }
        : { ok: false, error: 'redeploy_rejected' };
    }
    return notRun('invalid_recipe');
  };
}
