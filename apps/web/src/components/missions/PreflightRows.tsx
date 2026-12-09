import type { MissionPreflightCheck } from '@ethosagent/web-contracts';

const WORD: Record<MissionPreflightCheck['status'], string> = {
  pass: 'Pass',
  fail: 'Fail',
  warn: 'Warning',
  skipped: 'Skipped',
};

const LABEL: Record<MissionPreflightCheck['id'], string> = {
  schema: 'Charter and your limits',
  personality: 'Personality exists',
  llm_key: 'Model key present',
  judge_family: 'A judge from another model family',
  judge_model: 'A judge model is configured',
  sandbox_provider: 'Sandbox reachable',
  coding_agent: 'Coding agent installed',
  local_deploy: 'Docker and deploy ports',
  owner_channel: 'Your chat channel is set up',
  initiative: 'Linked initiatives are saved',
  verifier_mode: 'Goal verifier is on for this personality',
  workloads: 'Goals run in the sandbox',
  git_remote: 'Git remote exists',
  merge_path: 'A place to merge exists',
  check_image: 'Check image is pinned',
  think_ports: 'This host plans versions',
  network: 'Personality network policy allows the granted hosts',
  workspace_folder: 'Workspace folder is safe to mount',
  workspace_folder_live: 'Workspace folder is live on this machine',
  workspace_network: 'The box has no network',
  workspace_network_open: 'The box can reach the internet',
};

/** The setup check's answer as rows: what was checked, how it came out, and the fix when it did not. */
export function PreflightRows({ checks, ok }: { checks: MissionPreflightCheck[]; ok: boolean }) {
  return (
    <div className="mission-checks" data-mission-checks={ok ? 'ok' : 'failed'}>
      {checks.map((c) => (
        <div key={c.id} className="mission-check" data-check-id={c.id} data-check-status={c.status}>
          <span className={`mission-check-status mission-check-${c.status}`}>{WORD[c.status]}</span>
          <span className="mission-check-label">{LABEL[c.id]}</span>
          {c.message ? <span className="mission-muted">{c.message}</span> : null}
          {c.fix && c.status !== 'pass' && c.status !== 'skipped' ? (
            <span className="mission-muted">Fix: {c.fix}</span>
          ) : null}
        </div>
      ))}
    </div>
  );
}
