// The "Check setup" list (DT26) shows every preflight check the CLI shows, with its Fix line.
// Authored as .test.ts with createElement: the root vitest glob runs *.test.ts only.
import type { MissionPreflightCheck } from '@ethosagent/web-contracts';
import { MissionPreflightCheckSchema } from '@ethosagent/web-contracts';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { PreflightRows } from '../PreflightRows';

const FIXES: Record<string, string> = {
  initiative:
    'save initiative "scan" (ethos initiatives), or remove it from initiatives in the charter',
  verifier_mode:
    'set goals.verifier.mode: required and goals.verifier.personalities: engineer in config.yaml (other personalities are unaffected)',
  workloads:
    'add goals to execution.sandbox.workloads in config.yaml (for example: goals,evals,jobs,chat)',
  git_remote:
    'create the repository (git init --bare /srv/app.git), or set grant.git.create: true in the charter',
  merge_path:
    'add grant.git.remote (a repository path) or grant.github (org and repos) to the charter',
  check_image: 'set goals.verifier.image: <image>@sha256:<64 hex digest> in config.yaml',
  network: 'set safety.network.allow_private_urls: true in the engineer personality config.yaml',
};

describe('PreflightRows', () => {
  it('has a row label and the Fix line for each setup check id', () => {
    const checks: MissionPreflightCheck[] = Object.entries(FIXES).map(([id, fix]) => ({
      id: MissionPreflightCheckSchema.shape.id.parse(id),
      status: id === 'initiative' || id === 'check_image' || id === 'network' ? 'warn' : 'fail',
      message: `${id} message`,
      fix,
    }));
    const html = renderToStaticMarkup(createElement(PreflightRows, { checks, ok: false }));
    for (const [id, fix] of Object.entries(FIXES)) {
      expect(html, id).toContain(`data-check-id="${id}"`);
      // The fix is escaped as HTML text, so compare against the escaped form.
      expect(html, id).toContain(
        `Fix: ${fix.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')}`,
      );
    }
    expect(html).not.toContain('undefined');
  });

  it('shows no Fix line for a pass or a skipped check', () => {
    const html = renderToStaticMarkup(
      createElement(PreflightRows, {
        ok: true,
        checks: [
          { id: 'workloads', status: 'pass', fix: 'never shown' },
          { id: 'git_remote', status: 'skipped', message: 'cannot tell', fix: 'never shown' },
        ],
      }),
    );
    expect(html).not.toContain('Fix:');
  });
});
