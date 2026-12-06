// Public-suite runs in progress in this process (plan 02b, final review: concurrent re-import).
// `runEvalSuiteWith` marks its public suite for the whole run; `importPublicSuite` refuses while
// one is marked, because grading reads `harness-dataset.json`, which an import replaces. Pinned
// by `eval-public-import.test.ts` ('importPublicSuite during a run') and `run-eval-suite.test.ts`.
// Limitation: per process only. The web service and the CLI each have their own, so a CLI
// import during a web run (or the reverse) is not refused.

const active = new Map<string, number>();

/** Mark a run of `suiteId` in progress; the returned release is idempotent. */
export function markPublicRunActive(suiteId: string): () => void {
  active.set(suiteId, (active.get(suiteId) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const left = (active.get(suiteId) ?? 1) - 1;
    if (left > 0) active.set(suiteId, left);
    else active.delete(suiteId);
  };
}

/** Whether a run of `suiteId` is in progress in this process. */
export function publicRunActive(suiteId: string): boolean {
  return active.has(suiteId);
}
