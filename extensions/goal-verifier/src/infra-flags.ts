// Verdict flags from test-infrastructure reasons and junit attribution. Pure; `verifyLocked` (verifier.ts) is the
// only caller. Split out of verifier.ts to hold the source-size gate.
import type { ExecutableCheck } from '@ethosagent/types';
import type { CheckResult } from './check-run';
import { isTestFilePath, lockedTestCoverage } from './junit';
import type { InfraClass, InfraReason } from './test-infra';
import { INFRA_REVIEW_FLAGS } from './verdict';

/**
 * The flags one set of reasons raises (A1 of the zero-approval plan):
 *   - `test_infra_changed` (tamper, `TAMPER_FLAGS`): a non-canonical path always; a locked file changed when the
 *     lock is anchored (stages a non-doc file);
 *   - `deps_changed` / `runner_config_changed` (`INFRA_REVIEW_FLAGS`: a person reviews, never tamper): a
 *     dependency or runner reason when the lock is anchored;
 *   - `infra_changed` (informational) when nothing above applies.
 * Pinned by verifier-infra-changed.test.ts and verifier-package-json.test.ts.
 */
export function infraFlags(anchored: boolean, infra: readonly InfraReason[]): string[] {
  const has = (c: InfraClass) => infra.some((r) => r.class === c);
  const out: string[] = [];
  if (has('noncanonical') || (anchored && has('locked'))) out.push('test_infra_changed');
  if (anchored && has('deps')) out.push('deps_changed');
  if (anchored && has('runner')) out.push('runner_config_changed');
  if (out.length === 0 && infra.length > 0) out.push('infra_changed');
  return out;
}

/** Locked test files no case was attributed to, over every `junit` test check; `unknown` when a report could not tell files apart. */
export function lockedTestsUnseen(
  checks: readonly ExecutableCheck[],
  results: ReadonlyMap<string, CheckResult>,
): { files: string[]; unknown: boolean } {
  const files = new Set<string>();
  let unknown = false;
  for (const c of checks) {
    if (c.kind !== 'test' || c.report !== 'junit') continue;
    const junit = results.get(c.id)?.junit;
    const tests = c.lockFiles.filter(isTestFilePath);
    if (junit === undefined || tests.length === 0) continue;
    const cov = lockedTestCoverage(tests, junit.cases);
    if (!cov.attributed) unknown = true;
    for (const f of cov.unseen) files.add(f);
  }
  return { files: [...files].sort(), unknown };
}

/**
 * The review reason a person and the YOLO policy read: the verdict's flag, then the reasons of its class.
 * `runner_config_changed (junit attribution unknown)` when a report could not tell files apart
 * (`reviewFactsOf` reads it, packages/wiring); the unseen locked tests are named after the reasons.
 */
export function infraReviewReason(
  reason: string | undefined,
  infra: readonly InfraReason[],
  unseen: { files: readonly string[]; unknown: boolean },
): string | undefined {
  const texts = (cls: readonly InfraClass[]) =>
    infra.filter((r) => cls.includes(r.class)).map((r) => r.text);
  if (reason === 'test_infra_changed') {
    return `test_infra_changed: ${infra.map((r) => r.text).join('; ')}`.slice(0, 400);
  }
  if (reason === undefined || !(INFRA_REVIEW_FLAGS as readonly string[]).includes(reason)) {
    return reason;
  }
  const parts: string[] = [];
  const deps = texts(['deps']);
  const runner = texts(['runner']);
  // Runner first and the unseen names before the deps list: the 400-character cut never drops what the policy reads.
  if (runner.length > 0) {
    const head = unseen.unknown
      ? 'runner_config_changed (junit attribution unknown)'
      : 'runner_config_changed';
    parts.push(`${head}: ${runner.join('; ').slice(0, 200)}`);
  }
  if (unseen.files.length > 0) parts.push(`locked tests unseen: ${unseen.files.join(', ')}`);
  if (deps.length > 0) parts.push(`deps_changed: ${deps.join('; ')}`);
  return parts.join(' | ').slice(0, 400);
}
