import { posix } from 'node:path';
import { z } from 'zod';
import { clipText } from './text-limits';

/** What `milestones.scope_json` holds: a title, the goal text and the path globs the milestone may touch. */
export interface MilestoneScope {
  title: string;
  goal: string;
  /** Globs relative to the workspace: `**` any depth, `*` within one segment, `?` one character. */
  paths: string[];
}

/** What the evidence port reports after a milestone's goals ran. All of it is untrusted worker output. */
export interface MilestoneEvidence {
  /** Every file the milestone's goals changed, workspace-relative. */
  touched: string[];
  /** Whether the milestone's own checks passed. */
  passed: boolean;
  findings: string[];
  /** What the milestone did; becomes the next milestone's only memory. */
  summaryMd: string;
  /** The demo review (`reviewDemo`), when the milestone has recording-backed checks. Absent otherwise. */
  recording?: RecordingReview;
}

export type RecordingFailureCode = 'demo_unreachable' | 'demo_failed' | 'demo_unjudged';

export interface RecordingCheck {
  id: string;
  text: string;
}

export interface RecordingEvidenceItem {
  id: string;
  kind: 'screenshot' | 'worker_artifact';
  producer: 'runner' | 'worker';
  text: string;
  image?: { mediaType: string; data: string };
}

export interface RecordingVerdict {
  checkId: string;
  met: boolean;
  rationale: string;
  evidenceIds: string[];
}

export type RecordingReview =
  | { ok: false; code: RecordingFailureCode; reason: string }
  | { ok: true; verdicts: RecordingVerdict[] };

export interface RecordingJudgePort {
  slots: readonly { alias: string; family: string }[];
  judge(
    i: { goalText: string; check: RecordingCheck; evidence: RecordingEvidenceItem[] },
    signal: AbortSignal,
  ): Promise<{ met: boolean; rationale: string; evidenceIds: string[] }>;
}

export type MilestoneFinding =
  | { kind: 'scope'; path: string }
  | { kind: 'check'; text: string }
  | { kind: 'demo'; code: RecordingFailureCode | 'demo_check_unmet'; text: string };

export interface MilestoneVerdict {
  passed: boolean;
  findings: MilestoneFinding[];
  /** The screenshot evidence the judge panel cited for the recording-backed checks it found met. */
  evidenceIds?: string[];
}

const specChecksSchema = z.object({
  premortem: z.object({
    checks: z.array(z.object({ id: z.string(), text: z.string(), backing: z.string().optional() })),
  }),
});

/** The recording-backed checks of a locked spec (`backing: 'recording'`, `think/premortem.ts`). */
export function recordingChecksOf(specJson: string): RecordingCheck[] {
  let raw: unknown;
  try {
    raw = JSON.parse(specJson);
  } catch {
    return [];
  }
  const parsed = specChecksSchema.safeParse(raw);
  if (!parsed.success) return [];
  return parsed.data.premortem.checks
    .filter((c) => c.backing === 'recording')
    .map((c) => ({ id: c.id, text: c.text }));
}

/**
 * Hands each recording-backed check to the judge panel and keeps only verdicts the evidence backs.
 * - A panel with fewer than two model families is not cross-family, so nothing is judged
 *   (`demo_unjudged`). The panel is the verifier's (`createJudgePanel`), bound by the composition root.
 * - A check is met only when the panel says so AND every evidence id it cites is a screenshot this
 *   recording stored, and at least one is cited: a rationale alone proves nothing. The ids come
 *   back on the verdict (`evidenceIds`). A judge that throws leaves the check unmet.
 * Pinned by `__tests__/demo-review.test.ts`.
 */
export async function judgeRecordingChecks(
  i: {
    panel: RecordingJudgePort | null;
    goalText: string;
    checks: readonly RecordingCheck[];
    evidence: readonly RecordingEvidenceItem[];
  },
  signal: AbortSignal,
): Promise<RecordingReview> {
  const { panel } = i;
  if (panel === null || new Set(panel.slots.map((s) => s.family)).size < 2) {
    return { ok: false, code: 'demo_unjudged', reason: 'no cross-family judge panel is available' };
  }
  const shots = new Set(i.evidence.filter((e) => e.kind === 'screenshot').map((e) => e.id));
  const verdicts: RecordingVerdict[] = [];
  for (const check of i.checks) {
    let out: Awaited<ReturnType<RecordingJudgePort['judge']>> | null = null;
    try {
      out = await panel.judge({ goalText: i.goalText, check, evidence: [...i.evidence] }, signal);
    } catch {
      out = null;
    }
    const cited = out === null ? [] : [...new Set(out.evidenceIds)];
    const backed = cited.length > 0 && cited.every((id) => shots.has(id));
    verdicts.push({
      checkId: check.id,
      met: out?.met === true && backed,
      rationale: clipText(out?.rationale ?? 'the judge failed', MAX_FINDING_CHARS),
      evidenceIds: backed ? cited : [],
    });
  }
  return { ok: true, verdicts };
}

/** What a demo review adds to a verdict: a finding per failure or unmet check, the cited evidence ids. */
function recordingFindings(review: RecordingReview): {
  findings: MilestoneFinding[];
  evidenceIds: string[];
} {
  if (!review.ok) {
    return {
      findings: [
        {
          kind: 'demo',
          code: review.code,
          text: clipText(`${review.code}: ${review.reason}`, MAX_FINDING_CHARS),
        },
      ],
      evidenceIds: [],
    };
  }
  const unmet = review.verdicts.filter((v) => !v.met);
  return {
    findings: unmet.map((v) => ({
      kind: 'demo' as const,
      code: 'demo_check_unmet' as const,
      text: clipText(`demo_check_unmet: ${v.checkId}: ${v.rationale}`, MAX_FINDING_CHARS),
    })),
    evidenceIds: [...new Set(review.verdicts.filter((v) => v.met).flatMap((v) => v.evidenceIds))],
  };
}

const MAX_FINDINGS = 20;
const MAX_FINDING_CHARS = 500;
const MAX_PATH_CHARS = 300;

const scopeSchema = z.object({
  title: z.string().min(1),
  goal: z.string().min(1),
  paths: z.array(z.string().min(1)).min(1),
});

/** The scope a milestone row holds, or null when its JSON is not one. */
export function parseScope(scopeJson: string): MilestoneScope | null {
  let raw: unknown;
  try {
    raw = JSON.parse(scopeJson);
  } catch {
    return null;
  }
  const parsed = scopeSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

/** A workspace-relative POSIX path, or null for anything that is absolute, climbs out, or is not text. */
function cleanPath(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length === 0) return null;
  if (raw.includes('\\') || raw.includes('\0') || raw.startsWith('/')) return null;
  const n = posix.normalize(raw);
  if (n === '.' || n === '..' || n.startsWith('../') || n.endsWith('/')) return null;
  return n;
}

function globToRegExp(glob: string): RegExp {
  let out = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob.charAt(i);
    if (c === '*' && glob.charAt(i + 1) === '*') {
      i += 1;
      if (glob.charAt(i + 1) === '/') {
        i += 1;
        out += '(?:.*/)?';
      } else out += '.*';
    } else if (c === '*') out += '[^/]*';
    else if (c === '?') out += '[^/]';
    else out += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${out}$`);
}

/** True only for a clean path that matches one of `globs`. A path that climbs out is never in scope. */
export function inScope(path: unknown, globs: readonly string[]): boolean {
  const clean = cleanPath(path);
  if (clean === null) return false;
  return globs.some((g) => globToRegExp(g).test(clean));
}

/**
 * Decides a milestone: it passes only when its checks passed AND every touched file is inside the
 * scope. The scope test is run here, from the file list, not taken from the worker's say-so.
 * Pinned by `__tests__/milestone-scope.test.ts`.
 */
export function validateMilestone(
  scope: MilestoneScope,
  evidence: MilestoneEvidence,
): MilestoneVerdict {
  const findings: MilestoneFinding[] = [];
  for (const file of evidence.touched) {
    if (!inScope(file, scope.paths)) {
      findings.push({ kind: 'scope', path: clipText(String(file), MAX_PATH_CHARS) });
    }
  }
  if (!evidence.passed && evidence.findings.length === 0) {
    findings.push({ kind: 'check', text: 'the milestone checks failed' });
  }
  if (!evidence.passed) {
    for (const f of evidence.findings) {
      findings.push({ kind: 'check', text: clipText(String(f), MAX_FINDING_CHARS) });
    }
  }
  const demo = evidence.recording === undefined ? null : recordingFindings(evidence.recording);
  if (demo !== null) findings.push(...demo.findings);
  return {
    passed: evidence.passed && findings.length === 0,
    findings: findings.slice(0, MAX_FINDINGS),
    ...(demo === null || demo.evidenceIds.length === 0 ? {} : { evidenceIds: demo.evidenceIds }),
  };
}
