// Shared helpers of the creator-spec surfaces (web create form, `ethos goals create --checks`, `goal_create`, the web
// checks edit), kept beside spec.ts for its size budget. The rules themselves stay in spec.ts (`checkCreatorSpec`,
// `creatorSkipReason`, `verifierApplies`); this file only composes and formats them. Pinned by __tests__/creator-spec.test.ts.
import {
  type CreatorGoalLimits,
  type CreatorSkipReason,
  creatorSkipReason,
  type SpecIssue,
  verifierApplies,
} from './spec';

/** The settings the creator face reads: the union of what `verifierApplies` and `creatorSkipReason` need. */
export interface CreatorFaceSettings {
  mode: 'off' | 'optional' | 'required';
  personalities: 'all' | ReadonlySet<string>;
  smallGoalUsd: number;
  skipOrigins: ReadonlySet<string>;
}

/**
 * The two questions a create surface asks before accepting a creator spec, from ONE settings read: does the verifier
 * apply to the personality, and which skip rule would the goal hit. `needsApproval` asks the same owners of a stored goal.
 */
export function creatorFace(s: CreatorFaceSettings): {
  verifies(personalityId: string): boolean;
  creatorSkipReason(g: CreatorGoalLimits): CreatorSkipReason | null;
} {
  return {
    verifies: (personalityId) => verifierApplies(s, personalityId),
    creatorSkipReason: (g) => creatorSkipReason(s, g),
  };
}

/**
 * The `path: message` lines of a refused spec, joined by `sep`. Each surface chooses its own cap (`max`), cleaning of
 * path and message (`clean`, e.g. one line), path truncation (`maxPath`) and whether a trailing "N more" line is added.
 */
export function formatSpecIssues(
  issues: readonly SpecIssue[],
  o: {
    max: number;
    sep: string;
    clean?: (s: string) => string;
    maxPath?: number;
    showMore?: boolean;
  },
): string {
  const clean = o.clean ?? ((s: string) => s);
  const lines = issues.slice(0, o.max).map((i) => {
    const path = clean(i.path || '(spec)');
    const shown =
      o.maxPath !== undefined && path.length > o.maxPath ? `${path.slice(0, o.maxPath)}…` : path;
    return `${shown}: ${clean(i.message)}`;
  });
  const more = issues.length - lines.length;
  if (o.showMore && more > 0) lines.push(`…${more} more`);
  return lines.join(o.sep);
}
