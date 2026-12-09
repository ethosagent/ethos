// Workspace and package.json baseline capture and read-back for the verifier (decisions D3, P22, P24, P27).
//
// Split out of verifier.ts to hold the source-size gate; behaviour is unchanged. `GoalVerifier.captureBaseline`
// and `verifyLocked` call these. The baseline is runner-produced and content-addressed: it is stored with
// `EvidenceStore.putLockedFile` and read back through `EvidenceStore.read` (re-hashed). The FIRST baseline row of
// a kind wins (`baselineRow`), so an appended row can never replace it. The checks baseline (`CHECKS_BASELINE`)
// records how each `provenByBaseline` check ended before any work; `verifyLocked` reads it (`readChecksBaseline`).
import type { EvidenceRow, Goal, GoalStore, GoalVerificationStore } from '@ethosagent/types';
import { z } from 'zod';
import { sha256Hex } from './canonical';
import {
  CHECKS_BASELINE,
  type EvidenceStore,
  PACKAGE_MANIFESTS_BASELINE,
  WORKSPACE_BASELINE,
} from './evidence-store';
import { LockViolationError } from './lock';
import { parseListing } from './manifest-listing';
import { packageSources } from './package-binding';
import type { CheckSandbox } from './sandbox';
import { type PackageManifest, type PackageSnapshot, parsePackageManifest } from './test-infra';

const BaselineSchema = z.object({
  v: z.literal(1),
  gitHead: z.string().nullable(),
  listing: z.string(),
});

const PackagesSchema = z.object({
  v: z.literal(2),
  packages: z.record(z.string(), z.string()),
  links: z.record(z.string(), z.string().nullable()).optional(),
});

/** The sandbox answers at most this many paths per `readFiles` call (docker-sandbox.ts MAX_READ_PATHS). */
const READ_CHUNK = 100;

/** `sandbox.readFiles` in chunks the sandbox accepts; results come back in request order. */
export async function readChunked(
  sandbox: CheckSandbox,
  ws: string,
  paths: readonly string[],
  signal: AbortSignal,
): Promise<Awaited<ReturnType<CheckSandbox['readFiles']>>> {
  const out: Awaited<ReturnType<CheckSandbox['readFiles']>> = [];
  for (let at = 0; at < paths.length; at += READ_CHUNK) {
    out.push(...(await sandbox.readFiles(ws, paths.slice(at, at + READ_CHUNK), signal)));
  }
  return out;
}

/** How a check ended on the pre-change workspace. */
export type BaselineCheckStatus = 'pass' | 'fail' | 'unverifiable';

const ChecksBaselineSchema = z.object({
  v: z.literal(1),
  checks: z.record(z.string(), z.enum(['pass', 'fail', 'unverifiable'])),
});

export interface BaselineDeps {
  store: GoalStore & GoalVerificationStore;
  sandbox: CheckSandbox;
  evidence: EvidenceStore;
  workspaceFor(goal: Pick<Goal, 'id' | 'personalityId'>): string;
  /**
   * Runs every `provenByBaseline` check of the lock on the pre-change workspace (verifier.ts). Absent: none runs,
   * so no such check is ever proven and each stays weak at verify time.
   */
  runBaselineChecks?(goal: Goal): Promise<Record<string, BaselineCheckStatus>>;
}

export function createBaselineStore(deps: BaselineDeps) {
  const { store, sandbox, evidence } = deps;
  const readChunkedIn = (ws: string, paths: readonly string[], signal: AbortSignal) =>
    readChunked(sandbox, ws, paths, signal);

  async function captureBaseline(goal: Goal): Promise<void> {
    if (!store.getLock(goal.id)) return;
    if (baselineRow(goal.id, WORKSPACE_BASELINE)) return; // once: a second capture could only move the baseline
    const signal = new AbortController().signal;
    const ws = deps.workspaceFor(goal);
    const m = await sandbox.manifest(ws, signal);
    // manifest() accepts an empty tree (the worker's live tree can be emptied); a BASELINE cannot be empty,
    // it is what every later listing is compared with (manifest-listing.ts parseListing).
    if (m.listing === '') throw new Error('workspace is empty: no baseline can be captured');

    // Every package.json (outside node_modules) as the runner read it, parsed now, compared at verify (P22, P27).
    // Written BEFORE the manifest row: the manifest row is the "captured" marker, so a crash between the two
    // leaves a goal whose capture is simply redone.
    if (!baselineRow(goal.id, PACKAGE_MANIFESTS_BASELINE)) {
      // A symlinked package.json is read through its target (the sandbox refuses to read a symlink itself);
      // `links` remembers where, so an edit of the target at verify time is compared too.
      const { sources, links } = packageSources(parseListing(m.listing));
      const read = await readChunkedIn(ws, [...new Set(sources.values())], signal);
      const byPath = new Map(read.map((x) => [x.path, x]));
      const packages: Record<string, PackageManifest> = {};
      for (const [p, from] of sources) {
        const f = byPath.get(from);
        packages[p] =
          f !== undefined && 'content' in f ? parsePackageManifest(f.content) : 'unparsable';
      }
      const manifests = JSON.stringify({ v: 2, packages, links });
      await evidence.putLockedFile({
        goalId: goal.id,
        path: '(package.json manifests baseline)',
        text: manifests,
        sha256: sha256Hex(manifests),
        criterionId: PACKAGE_MANIFESTS_BASELINE,
        maxBytes: Number.MAX_SAFE_INTEGER,
      });
    }

    // fail_to_pass: each check strong only through its baseline runs now, before any work, so verify can tell a
    // check that failed before the change from one that already passed (`checkStrength`'s `failedAtBaseline`).
    // Also written before the manifest row, so a crash redoes it.
    if (deps.runBaselineChecks && !baselineRow(goal.id, CHECKS_BASELINE)) {
      const checks = JSON.stringify({ v: 1, checks: await deps.runBaselineChecks(goal) });
      await evidence.putLockedFile({
        goalId: goal.id,
        path: '(checks baseline)',
        text: checks,
        sha256: sha256Hex(checks),
        criterionId: CHECKS_BASELINE,
      });
    }

    const text = JSON.stringify({ v: 1, gitHead: m.gitHead, listing: m.listing });
    await evidence.putLockedFile({
      goalId: goal.id,
      path: '(workspace baseline)',
      text,
      sha256: sha256Hex(text),
      criterionId: WORKSPACE_BASELINE,
      maxBytes: Number.MAX_SAFE_INTEGER,
    });
  }

  /** The FIRST baseline row of a kind: appended rows can never override it. */
  function baselineRow(goalId: string, criterionId: string): EvidenceRow | null {
    return (
      store
        .listEvidence(goalId, { criterionId })
        .find((r) => r.kind === 'baseline' && r.purgedAt === null) ?? null
    );
  }

  async function readBaselineJson(row: EvidenceRow, what: string): Promise<unknown> {
    const read = await evidence.read(row, { operator: true });
    if (!('text' in read)) throw new LockViolationError(`${what}: ${read.refused}`);
    try {
      return JSON.parse(read.text);
    } catch {
      throw new LockViolationError(`${what} is not valid JSON`);
    }
  }

  async function readBaseline(goalId: string): Promise<
    | {
        gitHead: string | null;
        listing: string;
        /** Null when no package.json copy exists: verify then fails closed (test_infra_changed). */
        manifests: PackageSnapshot | null;
      }
    | 'missing'
  > {
    const row = baselineRow(goalId, WORKSPACE_BASELINE);
    if (!row) return 'missing';
    const parsed = BaselineSchema.safeParse(await readBaselineJson(row, 'workspace baseline'));
    if (!parsed.success) throw new LockViolationError('workspace baseline has the wrong shape');
    const manifestsRow = baselineRow(goalId, PACKAGE_MANIFESTS_BASELINE);
    let manifests: PackageSnapshot | null = null;
    if (manifestsRow) {
      const s = PackagesSchema.safeParse(
        await readBaselineJson(manifestsRow, 'package.json manifests baseline'),
      );
      if (!s.success)
        throw new LockViolationError('package.json manifests baseline has the wrong shape');
      manifests = s.data;
    }
    return { gitHead: parsed.data.gitHead, listing: parsed.data.listing, manifests };
  }

  /** How each check ended on the pre-change workspace; empty when no run was recorded (none proven). */
  async function readChecksBaseline(goalId: string): Promise<Record<string, BaselineCheckStatus>> {
    const row = baselineRow(goalId, CHECKS_BASELINE);
    if (!row) return {};
    const parsed = ChecksBaselineSchema.safeParse(await readBaselineJson(row, 'checks baseline'));
    if (!parsed.success) throw new LockViolationError('checks baseline has the wrong shape');
    return parsed.data.checks;
  }

  return { captureBaseline, readBaseline, readChecksBaseline };
}
