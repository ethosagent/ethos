import type { ExecutableCheck, GoalCheckDraft, Matcher } from '@ethosagent/types';
import { evaluateApproval } from './review-service';

// What an approver reads before locking a spec, and what warns them. One renderer and one warning
// source for every surface (CLI, slash, channel card, web via `goals.checks.get`), so a surface cannot
// show less than another. Pinned by __tests__/describe.test.ts: one test per T2 trigger of `classifyTier`
// (tier.ts) asserts that the trigger appears in the lines.

function describeMatcher(m: Matcher): string {
  switch (m.op) {
    case 'equals':
      return `equals ${JSON.stringify(m.value)}${m.trim ? ' (trimmed)' : ''}`;
    case 'contains':
      return `contains ${JSON.stringify(m.value)}`;
    case 'not_contains':
      return `does not contain ${JSON.stringify(m.value)}`;
    case 'regex':
      return `matches /${m.pattern}/${m.flags ?? ''}`;
    case 'json_equals':
      return `${m.path} == ${JSON.stringify(m.value)}`;
    case 'number':
      return `number${m.path ? ` at ${m.path}` : ''} ${m.cmp} ${m.value}`;
  }
}

/**
 * Every fact about a check that changes what runs or its tier, one per line, the thing to run first.
 * Secret references are shown as written (`${secrets:NAME}`); this never resolves one.
 */
export function describeCheck(c: ExecutableCheck): string[] {
  const lines: string[] = [];
  switch (c.kind) {
    case 'test':
      lines.push(c.run, `locks: ${c.lockFiles.join(', ') || 'none'}   report: ${c.report}`);
      if (c.network === 'egress') lines.push('network: egress');
      if (c.minPassed !== undefined) lines.push(`min passed: ${c.minPassed}`);
      if (c.requiredTests?.length) lines.push(`requires: ${c.requiredTests.join(', ')}`);
      break;
    case 'command': {
      lines.push(
        c.run,
        [
          `exit ${c.expectExit ?? 0}`,
          ...(c.stdout ? [`stdout ${describeMatcher(c.stdout)}`] : []),
          ...(c.stderr ? [`stderr ${describeMatcher(c.stderr)}`] : []),
          ...(c.network === 'egress' ? ['network: egress'] : []),
          ...(c.workspace === 'readonly' ? ['workspace: readonly'] : []),
        ].join('   '),
      );
      for (const [k, v] of Object.entries(c.env ?? {})) lines.push(`env ${k}=${v}`);
      if (c.lockFiles?.length) lines.push(`locks: ${c.lockFiles.join(', ')}`);
      break;
    }
    case 'http':
      lines.push(
        `${c.method} ${c.url}`,
        `expect status ${[c.expectStatus].flat().join(' or ')}${c.body_match ? `   body ${describeMatcher(c.body_match)}` : ''}`,
      );
      for (const [k, v] of Object.entries(c.headers ?? {})) lines.push(`header ${k}: ${v}`);
      if (c.body !== undefined) lines.push(`body ${c.body}`);
      if (c.allowPrivateNetwork) lines.push('private network allowed');
      break;
    case 'sql':
      lines.push(`${c.driver}  ${c.query}`, `expect: ${describeMatcher(c.expect)}   dsn: ${c.dsn}`);
      break;
    case 'file':
      lines.push(`${c.path} ${c.exists ? 'exists' : 'does not exist'}`);
      if (c.content) lines.push(`content ${describeMatcher(c.content)}`);
      if (c.maxBytes !== undefined) lines.push(`max bytes: ${c.maxBytes}`);
      break;
  }
  if (c.timeoutSec !== undefined) lines.push(`timeout ${c.timeoutSec}s`);
  return lines;
}

/**
 * Warning codes to show before approval: `weak_spec` (no strong check), `docker_unavailable` (a
 * sandboxed check cannot run), `already_passing:<checkId>`, `workspace_modified:<n>` (n attempts already ran, a D13 upgrade). Surfaces render prose from the codes.
 */
export function approvalWarnings(i: {
  draft: Pick<GoalCheckDraft, 'spec' | 'draftedBy'>;
  dockerAvailable: boolean;
  alreadyPassing?: readonly string[];
  /** Attempts that already ran: the checks were drafted late (`checks draft`), so the workspace is not untouched. */
  attemptsRun?: number;
}): string[] {
  const out: string[] = [];
  if (!evaluateApproval(i.draft, 'never').strong) out.push('weak_spec');
  // Every kind but `http` runs in a container (`http` runs on the host through `safeFetch`).
  if (i.draft.spec.checks.some((c) => c.kind !== 'http') && !i.dockerAvailable) {
    out.push('docker_unavailable');
  }
  for (const id of i.alreadyPassing ?? []) out.push(`already_passing:${id}`);
  if (i.attemptsRun !== undefined && i.attemptsRun > 0)
    out.push(`workspace_modified:${i.attemptsRun}`);
  return out;
}
