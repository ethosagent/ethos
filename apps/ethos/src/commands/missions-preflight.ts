import type { PreflightCheck, PreflightResult } from '@ethosagent/wiring';

/** The check ids as a person reads them (plan missions, `preflight` sample). */
const CHECK_LABELS: Record<PreflightCheck['id'], string> = {
  schema: 'charter schema and constitution ceilings',
  personality: 'personality resolves',
  llm_key: 'LLM provider key present',
  judge_family: 'judge from a different model family',
  judge_model: 'a judge model is configured',
  sandbox_provider: 'sandbox provider reachable',
  coding_agent: 'coding agent installed',
  local_deploy: 'Docker running; deploy ports free',
  owner_channel: 'owner channel adapter configured',
  initiative: 'linked initiatives are saved',
  verifier_mode: 'goal verifier is on for this personality',
  workloads: 'goals run in the sandbox',
  git_remote: 'git remote exists',
  merge_path: 'a place to merge exists',
  check_image: 'check image is pinned',
  think_ports: 'this host plans versions',
  network: 'personality network policy allows the granted hosts',
  workspace_folder: 'workspace folder is safe to mount',
  workspace_folder_live: 'workspace folder is live on this machine',
  workspace_network: 'the box has no network',
  workspace_network_open: 'the box can reach the internet',
};
const STATUS_WORD: Record<PreflightCheck['status'], string> = {
  pass: 'PASS',
  fail: 'FAIL',
  warn: 'WARN',
  skipped: 'SKIP',
};

/** One line per check (a Fix line for every check that did not pass), then a count line. */
export function renderPreflight(result: PreflightResult): string[] {
  const lines = result.checks.map((c) => {
    const detail = c.message ? `: ${c.message}` : '';
    const fix = c.status === 'pass' || c.status === 'skipped' || !c.fix ? '' : `. Fix: ${c.fix}`;
    return `${STATUS_WORD[c.status].padEnd(4)}  ${c.id}  ${CHECK_LABELS[c.id]}${detail}${fix}`;
  });
  const count = (s: PreflightCheck['status']) => result.checks.filter((c) => c.status === s).length;
  const warn = count('warn');
  const skipped = count('skipped');
  lines.push(
    `${count('fail')} failed, ${warn} ${warn === 1 ? 'warning' : 'warnings'}, ${skipped} skipped`,
  );
  return lines;
}
