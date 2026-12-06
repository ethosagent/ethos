// A leaf (no local imports) so eval-public-import and eval-public-suites can share the refusal
// without importing eval-run, which imports them: `__tests__/eval-public-cycles.test.ts`.

/** The refusal when `evalDockerAvailable()` is false; the cause is `ethos eval validate --docker`'s. */
export const EVAL_DOCKER_UNAVAILABLE = {
  cause: 'Docker is not available',
  action: 'Start Docker, then start the run again.',
} as const;
