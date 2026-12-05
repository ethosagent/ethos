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
  if (check.kind === 'http' || (check.kind === 'command' && check.network === 'egress')) {
    return 'T1';
  }
  return 'T0';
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
