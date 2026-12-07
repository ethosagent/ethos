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
}

export type MilestoneFinding = { kind: 'scope'; path: string } | { kind: 'check'; text: string };

export interface MilestoneVerdict {
  passed: boolean;
  findings: MilestoneFinding[];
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
  return {
    passed: evidence.passed && findings.length === 0,
    findings: findings.slice(0, MAX_FINDINGS),
  };
}
