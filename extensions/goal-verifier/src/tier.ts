import type {
  ApprovalTier,
  ExecutableCheck,
  SecretRefString,
  VerifierSpec,
} from '@ethosagent/types';

const T2_TIMEOUT_SEC = 300;

/** What `classifyTier` escalates to T2, in words, for the approval surfaces (web tooltip, via `checks.get`). Keep in step with `checkTier`; pinned by tier.test.ts "T2_TRIGGERS". */
export const T2_TRIGGERS: readonly string[] = [
  'an SQL check',
  'a secret reference (${secrets:NAME}) in a command env or an http header',
  'an http check that allows the private network',
  `a timeout over ${T2_TIMEOUT_SEC} s`,
];

function isSecretRef(s: string): s is SecretRefString {
  return s.includes('${secrets:');
}

function hasSecret(check: ExecutableCheck): boolean {
  switch (check.kind) {
    case 'command':
      return Object.values(check.env ?? {}).some(isSecretRef);
    case 'http':
      return Object.values(check.headers ?? {}).some(isSecretRef);
    case 'sql':
      return true; // dsn is a secret ref by contract
    default:
      return false;
  }
}

function checkTier(check: ExecutableCheck): ApprovalTier {
  if (
    check.kind === 'sql' ||
    hasSecret(check) ||
    (check.kind === 'http' && check.allowPrivateNetwork === true) ||
    (check.timeoutSec ?? 0) > T2_TIMEOUT_SEC
  ) {
    return 'T2';
  }
  if (
    check.kind === 'http' ||
    ((check.kind === 'command' || check.kind === 'test') && check.network === 'egress')
  ) {
    return 'T1';
  }
  return 'T0';
}

/**
 * Why a mission goal's check spec is refused when one of its checks sets `allowPrivateNetwork`, or
 * `null`. A mission goal's `http` checks run through `missionFetch`, which ignores the flag and
 * exempts only the ports in the charter's `grant.network.allow`, so the flag would only cost a T2
 * approval and show "private network allowed" for nothing. Enforcers: `goal_propose_checks`
 * (extensions/tools-goals/src/index.ts) and `GoalReviewWebService.edit`
 * (apps/web-api/src/services/goal-review.service.ts); pinned by `propose-checks.test.ts` and
 * `goal-review.service.test.ts`.
 */
export function missionPrivateNetworkRefusal(spec: VerifierSpec): string | null {
  return spec.checks.some((c) => c.kind === 'http' && c.allowPrivateNetwork === true)
    ? 'mission_private_network_use_grant: a mission goal cannot set allowPrivateNetwork; list the port in the charter grant.network.allow instead'
    : null;
}

/** Decisions D4: tier is the maximum over the spec's checks (rubric-only specs are T0). */
export function classifyTier(spec: VerifierSpec): ApprovalTier {
  let tier: ApprovalTier = 'T0';
  for (const check of spec.checks) {
    const t = checkTier(check);
    if (t === 'T2') return 'T2';
    if (t === 'T1') tier = 'T1';
  }
  return tier;
}
