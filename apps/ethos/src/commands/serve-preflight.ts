// `ethos serve` startup runtime preflight (plan actionable-failures §4.9, D8).
//
// Reports the failing runtime checks of the docker-posture personalities, each with the command
// that fixes it (`docker pull <ref>`). It does not mutate: it runs `runtimePreflight`, whose deps
// carry only probes and no pull or fix capability. It does not block or fail startup: the caller
// does not await it, and `startRuntimePreflight` never rejects (serve-preflight.test.ts, "never
// rejects"). It prints nothing once shutdown has begun (`isClosed`, same test file, "after
// shutdown").
//
// Which personalities: those whose resolved posture is `docker` (`postureFor`, the loop's
// `executionPostureFor`, resolved first and cheap). `runtimePreflight` resolves each id through
// the exec routing, which builds that personality's backend; limiting it to docker ones means
// startup never eagerly builds an ssh or cloud-sandbox backend just to report. The docker probes
// run once per call however many ids there are.

import {
  type DiagnoseRuntimeDeps,
  type PreflightFinding,
  runtimePreflight,
} from '@ethosagent/wiring';

export interface RuntimePreflightOptions {
  deps: DiagnoseRuntimeDeps | undefined;
  personalityIds: readonly string[];
  /** `executionPostureFor` of the loop: only ids whose posture is `docker` are diagnosed. */
  postureFor: (personalityId: string) => { backend: string } | undefined;
  /** True once shutdown has begun; nothing is printed after that. */
  isClosed?: () => boolean;
  /** The CLI's output path (serve passes `console.warn`); injected so the lines are testable. */
  write: (line: string) => void;
}

/** Findings worth a startup line: errors. A `warn` ("not checked", "could not tell") is `diagnose`'s to show. */
function reportable(findings: PreflightFinding[]): PreflightFinding[] {
  return findings.filter((f) => f.check.status === 'error');
}

/** Resolves to the number of printed findings (personality x check); never rejects. */
export async function startRuntimePreflight(opts: RuntimePreflightOptions): Promise<number> {
  const { deps, write, isClosed } = opts;
  const personalityIds = opts.personalityIds.filter(
    (id) => opts.postureFor(id)?.backend === 'docker',
  );
  if (!deps || personalityIds.length === 0) return 0;
  try {
    const findings = reportable(await runtimePreflight(personalityIds, deps));
    if (isClosed?.()) return 0;
    // One block per distinct (check, message, command): fifty docker personalities that share an
    // unpulled image get one `docker pull` line, not fifty.
    const groups = new Map<string, { ids: string[]; finding: PreflightFinding }>();
    for (const f of findings) {
      const key = `${f.check.id}\n${f.check.message}\n${f.check.remedy?.command ?? ''}`;
      const g = groups.get(key);
      if (g) g.ids.push(f.personalityId);
      else groups.set(key, { ids: [f.personalityId], finding: f });
    }
    for (const { ids, finding } of groups.values()) {
      write(`[serve] runtime check failed for ${ids.join(', ')}: ${finding.check.message}`);
      const remedy = finding.check.remedy;
      if (remedy) write(`[serve]   fix: ${remedy.command ?? remedy.summary}`);
    }
    return findings.length;
  } catch {
    return 0;
  }
}
