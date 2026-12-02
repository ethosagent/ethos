// The replay arm's composition root (plan `trust-before-reach.md` Part 4,
// L-T3, Design section 3).
//
// A replay measures a learning candidate: the same frozen case runs twice, once
// on a loop that sees what is live (the BASELINE arm) and once on a loop that
// sees exactly one path (or, for a variant, one shadow list) differently (the CANDIDATE arm). L-T4 owns the cases,
// the scoring and the verdict; this module owns the two loops and the isolation
// between them and the operator's state.
//
// Why it lives in wiring and not in `@ethosagent/learning-inbox`: assembling an
// `AgentLoop` is `createAgentLoop`'s job, and wiring sits ABOVE extensions in
// the layer model (ARCHITECTURE.md §II). The inbox package owns the primitive
// (`OverlayStorage`) and stays dependency-light; this module is where that
// primitive meets a real loop.
//
// The three enforcers, named rather than assumed (rule 12):
//
//   1. `OverlayStorage` (`extensions/learning-inbox/src/overlay-storage.ts`) —
//      what the arm READS. The shadow list (one path for a candidate, several for a variant); every write, append, remove,
//      rename, mkdir and chmod throws `BoundaryError`. BOTH arms take one: a
//      baseline is a measurement too, and must not write either.
//   2. `CreateAgentLoopOptions.replay` (`./index.ts`) — what the arm IS. The
//      overlay becomes `WiringContext.storage` AND the loop's own `storage`
//      handle; the session store becomes the injected in-memory one;
//      `disablePostTurnLearning` is forced on, so no `ImprovementFork` and no
//      memory capture; memory is wrapped read-only; the context log and content
//      store are left off.
//   3. `RunOptions.dryRun` (X-D6) — what stops the arm PUBLISHING.
//      `DefaultToolRegistry.executeParallel` (`packages/core/src/tool-registry.ts`)
//      returns `synthesizeDryRunResult` without calling `tool.execute`, so no
//      tool runs at all, and the outbox gate inside `executeSendMessage`
//      (`extensions/tools-messaging/src/index.ts`) never queues a row. The
//      overlay CANNOT cover that on its own: `outbox.db` is a raw SQLite path,
//      not a `Storage` path. `REPLAY_RUN_OPTIONS` below carries the flag the
//      runner must pass; a runner that drops it is running the candidate for
//      real.
//
// Pinned by `./__tests__/replay-isolation.test.ts`.

import { join } from 'node:path';
import { InMemorySessionStore } from '@ethosagent/core';
import {
  assertNever,
  compareVariantRel,
  lessonPromotionBytes,
  type OverlayShadow,
  OverlayStorage,
  parseVariantContent,
} from '@ethosagent/learning-inbox';
import { parseLivingSoul, serializeLivingSoul } from '@ethosagent/personalities';
import { FsStorage, ScopedStorage } from '@ethosagent/storage-fs';
import type { SessionStore, Storage } from '@ethosagent/types';
import {
  type CreateAgentLoopOptions,
  type CreateAgentLoopResult,
  createAgentLoop,
  type WiringConfig,
} from './index';
import { DEV_FAKE_STATE_DIR } from './sandbox-builtins';

export type { OverlayShadow } from '@ethosagent/learning-inbox';

/**
 * The `RunOptions` fields a replay turn MUST carry, whichever arm it is.
 * `dryRun` is the publication gate (X-D6); `temperature: 0` is what makes two
 * arms comparable at all. The runner (L-T4) spreads this and adds the per-case
 * `sessionKey` (`replay:<cid>:<arm>:<caseId>`, one of X-D7's never-learned
 * prefixes) and `dryRunMaxToolCalls`.
 */
export const REPLAY_RUN_OPTIONS = { dryRun: true, temperature: 0 } as const;

/**
 * The candidate fields a shadow is built from. A lesson also needs its id and personality:
 * its bytes stamp the id and the live playbook is parsed per personality.
 */
export type ReplayCandidateRef =
  | {
      kind: 'skill' | 'expression' | 'variant';
      /** The live path (the personality dir for a variant) the candidate would land on (`LearningCandidate.destination`). */
      destination: string;
      /** The candidate's own bytes: a whole skill file, an Expression region, or variant JSON. */
      content: string;
    }
  | {
      kind: 'lesson';
      id: string;
      personalityId: string;
      /** Must be the personality's playbook path (checked by `lessonPromotionBytes`). */
      destination: string;
      /** The lesson delta JSON. */
      content: string;
    };

/**
 * The path(s) a replay arm sees differently: one for a candidate, a list for a variant.
 *
 *  - A SKILL candidate shadows its `destination` with its own bytes. When the
 *    candidate is a create, the overlay also makes the file appear in
 *    `listEntries`, which is what `UniversalScanner.discoverFiles`
 *    (`extensions/skills/src/universal-scanner.ts`) walks — a skill it does not
 *    list is a skill the model never sees.
 *  - An EXPRESSION candidate shadows `soulFile` with
 *    `serializeLivingSoul({ core, expression: candidate, learningLog })` read
 *    from the CURRENT file, so Core and the learning log are byte-identical to
 *    disk and only the Expression region differs. That is the whole safety
 *    claim of Expression evolution: Core is out of reach (`living-soul.ts`
 *    grammar; `extensions/personalities/src/__tests__/living-soul-core-invariant.test.ts`).
 *
 *  - A LESSON candidate shadows the playbook path with the bytes the playbook WOULD have
 *    after promotion: the live playbook, strictly parsed, with the delta applied.
 *
 * Throws when an Expression candidate's `destination` does not exist: a
 * personality with no SOUL.md has no Core to preserve, and inventing one would
 * measure a soul nobody wrote. A lesson throws for the same reason when the live
 * playbook is corrupt (`PlaybookCorruptError`) or the delta is stale against it:
 * either would make the baseline wrong, so the replay does not run.
 */
export async function shadowForCandidate(
  candidate: ReplayCandidateRef & { kind: 'skill' | 'expression' },
  deps: { storage: Storage },
): Promise<OverlayShadow>;
export async function shadowForCandidate(
  candidate: ReplayCandidateRef & { kind: 'variant' },
  deps: { storage: Storage },
): Promise<OverlayShadow[]>;
export async function shadowForCandidate(
  candidate: ReplayCandidateRef & { kind: 'lesson' },
  deps: { storage: Storage; dataDir: string },
): Promise<OverlayShadow>;
export async function shadowForCandidate(
  candidate: ReplayCandidateRef,
  deps: { storage: Storage; dataDir: string },
): Promise<OverlayShadow | OverlayShadow[]>;
export async function shadowForCandidate(
  candidate: ReplayCandidateRef,
  deps: { storage: Storage; dataDir?: string },
): Promise<OverlayShadow | OverlayShadow[]> {
  switch (candidate.kind) {
    case 'skill':
      return { path: candidate.destination, content: candidate.content };
    case 'expression':
      return expressionShadow(candidate, deps);
    case 'variant':
      return variantShadows(candidate);
    case 'lesson':
      return lessonShadow(candidate, deps);
    default:
      return assertNever(candidate, 'candidate kind');
  }
}

/**
 * A VARIANT candidate shadows every file it changes under the personality dir (the whole
 * variant is the measured unit, D13): its bytes for a write, `null` (hidden) for a remove.
 * Surface and Core safety are the surface check's (`checkVariantSurface`), not this function's.
 */
function variantShadows(candidate: ReplayCandidateRef): OverlayShadow[] {
  const content = parseVariantContent(candidate.content);
  if (!content)
    throw new Error('Cannot build a variant shadow: candidate content is not valid variant JSON.');
  return [...content.files]
    .sort((a, b) => compareVariantRel(a.rel, b.rel))
    .map((f) => ({
      path: join(candidate.destination, f.rel),
      content: f.action === 'remove' ? null : (f.content ?? ''),
    }));
}

async function lessonShadow(
  candidate: ReplayCandidateRef & { kind: 'lesson' },
  deps: { storage: Storage; dataDir?: string },
): Promise<OverlayShadow> {
  if (!deps.dataDir) throw new Error('Cannot build a lesson shadow: no dataDir.');
  // The same bytes `promoteLesson` would write: one implementation, so the two cannot drift.
  return lessonPromotionBytes({ storage: deps.storage, dataDir: deps.dataDir }, candidate);
}

async function expressionShadow(
  candidate: ReplayCandidateRef,
  deps: { storage: Storage },
): Promise<OverlayShadow> {
  const body = await deps.storage.read(candidate.destination);
  if (body === null) {
    throw new Error(
      `Cannot build an Expression shadow: ${candidate.destination} does not exist. ` +
        `A replay preserves the Core that is on disk; there is none to preserve.`,
    );
  }
  const current = parseLivingSoul(body);
  return {
    path: candidate.destination,
    content: serializeLivingSoul({
      core: current.core,
      expression: candidate.content,
      learningLog: current.learningLog,
    }),
  };
}

/**
 * Everything `createAgentLoop` takes, minus the four fields a replay arm
 * decides for itself. `oneShot` and `disableDocker` are fixed (Design section
 * 3): an arm runs one turn and exits, and a measurement has no business
 * starting containers.
 */
export type CreateReplayLoopOptions = Omit<
  CreateAgentLoopOptions,
  'replay' | 'oneShot' | 'disableDocker' | 'disablePostTurnLearning'
> & {
  /**
   * The path(s) this arm sees differently, or `null` for the BASELINE arm — which
   * still gets an overlay, so it cannot write either.
   */
  shadow: OverlayShadow | readonly OverlayShadow[] | null;
  /**
   * The arm's session store. Defaults to a fresh `InMemorySessionStore`, the
   * same isolation `ImprovementFork.run` step 4 uses. Passed in when the runner
   * wants to seed a case's context messages before the turn.
   */
  session?: SessionStore;
  /**
   * The storage the overlay decorates. Defaults to the real filesystem — a
   * replay reads the operator's live personalities, skills and memory; that is
   * the point. Injected in tests.
   */
  baseStorage?: Storage;
  /**
   * RunOptions spread LAST into every `loop.run` of this arm, so a caller cannot override them.
   * Tools such as write_file and terminal bypass the overlay, so `dryRun` must not depend on the
   * runner: the replayer passes `REPLAY_RUN_OPTIONS`, the variant loop adds its cap. Pinned by
   * `__tests__/variant-isolation.test.ts` "caller cannot turn dryRun off".
   */
  forcedRunOptions?: ForcedRunOptions;
};

/**
 * The sandbox runtime's own Storage in a replay arm (`replay.sandboxStorage`): reads the state dir,
 * writes ONLY the dev fake provider's state dir. Built-in providers write nothing through Storage
 * (the ledger is raw SQLite, `compose-sandbox.ts` `openLedger`), so an eval box stays tracked
 * while every other write is refused. Pinned by `__tests__/variant-sandbox-mode.test.ts`.
 */
function sandboxBookkeepingStorage(base: Storage, dataDir: string): Storage {
  return new ScopedStorage(base, {
    read: [`${dataDir}/`],
    write: [join(dataDir, DEV_FAKE_STATE_DIR, '/')],
    stateDirs: [dataDir],
  });
}

type LoopRunOptions = NonNullable<Parameters<CreateAgentLoopResult['loop']['run']>[1]>;
export type ForcedRunOptions = Readonly<Partial<LoopRunOptions>>;

/**
 * Assemble one arm of a replay. The caller disposes it (`result.dispose()`) —
 * `createAgentLoop` opens sqlite handles for every loop, replay or not.
 */
export async function createReplayLoop(
  config: WiringConfig,
  opts: CreateReplayLoopOptions,
): Promise<CreateAgentLoopResult> {
  const { shadow, session, baseStorage, forcedRunOptions, ...rest } = opts;
  const base = baseStorage ?? new FsStorage();
  const storage = new OverlayStorage(base, shadow);
  const runtime = await createAgentLoop(config, {
    ...rest,
    oneShot: true,
    disableDocker: true,
    replay: {
      storage,
      session: session ?? new InMemorySessionStore(),
      sandboxStorage: sandboxBookkeepingStorage(base, rest.dataDir),
    },
  });
  if (forcedRunOptions) {
    // Delegates to the loop's own bound `run`: no new `AgentLoop.run` site (audience-census.test.ts).
    const inner = runtime.loop.run.bind(runtime.loop);
    runtime.loop.run = (text, callerOpts) => inner(text, { ...callerOpts, ...forcedRunOptions });
  }
  return runtime;
}
