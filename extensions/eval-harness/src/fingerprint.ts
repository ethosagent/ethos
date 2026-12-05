// D13 — the config fingerprint of a run. Pure: wiring fills the values,
// `analyzeRun` diffs the fields. Pinned by `__tests__/fingerprint.test.ts`.

import { createHash } from 'node:crypto';

/** One suite's fingerprint inside a run (D13). */
export interface EvalFingerprint {
  ethosVersion: string;
  gitSha?: string;
  provider: string;
  model: string;
  tierOverride?: string;
  personalityId: string;
  personalityHash: string;
  toolsetHash: string;
  suiteVersion: string;
  taskSetHash: string;
  /** Image ref → its `sha256:` digest, one entry per distinct task image. */
  images: Record<string, string>;
  /** `null`: no temperature is sent, so the provider default applies. */
  temperature: number | null;
  seedPolicy: string;
}

/**
 * What a run row stores as `fingerprint_json`: one fingerprint per suite the
 * run covered, so `changed` can be computed per suite.
 */
export interface RunFingerprint {
  suites: Record<string, EvalFingerprint>;
}

/** `seed = uint32(sha256(runSeed‖taskId‖attempt))` (`attemptSeedUint32`, suite-runner.ts). */
export const SEED_POLICY = 'sha256(runSeed,taskId,attempt):uint32be';

/** Locale-independent, so a key never depends on the host's ICU data. */
function codeUnitCompare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function canonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    const entries = Object.entries(value).sort(([a], [b]) => codeUnitCompare(a, b));
    for (const [key, member] of entries) {
      if (member !== undefined) out[key] = canonicalValue(member);
    }
    return out;
  }
  return value;
}

/** JSON with object keys sorted at every depth and `undefined` members dropped. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalValue(value));
}

/** `sha256(canonicalJson(value))`, hex. */
export function fingerprintKey(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value)).digest('hex');
}

/** Order-independent hash of the tasks a run planned: id and task.yaml bytes. */
export function taskSetHash(
  tasks: ReadonlyArray<{ manifest: { id: string }; taskYaml: string }>,
): string {
  const digest = createHash('sha256');
  const sorted = [...tasks].sort((a, b) => codeUnitCompare(a.manifest.id, b.manifest.id));
  for (const task of sorted) {
    digest.update(task.manifest.id).update('\0').update(task.taskYaml).update('\0');
  }
  return digest.digest('hex');
}

/** Key of one suite's fingerprint inside a run (R11); `null` when the run did not cover it. */
export function suiteFingerprintKey(run: RunFingerprint, suiteId: string): string | null {
  const suite = run.suites[suiteId];
  return suite === undefined ? null : fingerprintKey(suite);
}
