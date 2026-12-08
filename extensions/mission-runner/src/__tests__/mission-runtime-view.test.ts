import type { MissionCharter } from '@ethosagent/types';
import { describe, expect, it, vi } from 'vitest';
import { LEVEL_LABELS, MODE_LABELS } from '../tell/labels';
import {
  JUDGE_NONE_TEXT,
  type MissionRuntimePorts,
  renderRunsOnLine,
  resolveMissionRuntime,
} from '../tell/runtime';

const PERSONALITIES: Record<
  string,
  { id: string; name: string; model?: string; provider?: string }
> = {
  engineer: { id: 'engineer', name: 'Engineer', model: 'claude-opus-4', provider: 'anthropic' },
  plain: { id: 'plain', name: 'Plain' },
};

function ports(over: Partial<MissionRuntimePorts> = {}): MissionRuntimePorts {
  return {
    personality: (id) => PERSONALITIES[id],
    machineModel: async () => ({ model: 'claude-sonnet-4', provider: 'anthropic' }),
    defaultSandboxProvider: async () => 'sandbox-docker',
    judge: async () => ({ alias: 'gpt-judge', family: 'openai' }),
    ...over,
  };
}

const charter = (workspace?: MissionCharter['workspace']): Pick<MissionCharter, 'workspace'> =>
  workspace === undefined ? {} : { workspace };

describe('resolveMissionRuntime', () => {
  it('model and provider come from the personality, never the charter', async () => {
    const view = await resolveMissionRuntime(ports(), {
      personalityId: 'engineer',
      // A charter has no model key (`.strict()`), but even a stray field on the object is not read.
      charter: { ...charter({ provider: 'e2b' }), model: 'ignored' } as Pick<
        MissionCharter,
        'workspace'
      >,
    });
    expect(view.model).toEqual({
      model: 'claude-opus-4',
      provider: 'anthropic',
      from: 'Engineer',
      inherited: false,
    });
    expect(view.line).toContain('Model: claude-opus-4 (from Engineer)');
  });

  it('a personality with no model of its own shows the machine default and says so', async () => {
    const view = await resolveMissionRuntime(ports(), {
      personalityId: 'plain',
      charter: charter(),
    });
    expect(view.model).toEqual({
      model: 'claude-sonnet-4',
      provider: 'anthropic',
      from: 'Plain',
      inherited: true,
    });
    expect(view.line).toContain('Model: claude-sonnet-4 (from Plain, the machine default)');
  });

  it('an inherited model shows the machine provider, not a stale provider on the personality', async () => {
    const view = await resolveMissionRuntime(
      ports({
        personality: () => ({ id: 'stale', name: 'Stale', provider: 'codex' }),
        machineModel: async () => ({ model: 'gpt-5.6-sol', provider: 'azure' }),
      }),
      { personalityId: 'stale', charter: charter() },
    );
    expect(view.model).toEqual({
      model: 'gpt-5.6-sol',
      provider: 'azure',
      from: 'Stale',
      inherited: true,
    });
  });

  it('sandbox and coding agent: the charter wins, then the machine default, then claude', async () => {
    const own = await resolveMissionRuntime(ports(), {
      personalityId: 'engineer',
      charter: charter({ provider: 'e2b', coding_agent: 'codex' }),
    });
    expect(own.sandbox).toEqual({ provider: 'e2b', source: 'charter' });
    expect(own.codingAgent).toEqual({ name: 'codex', source: 'charter' });
    const dflt = await resolveMissionRuntime(ports(), {
      personalityId: 'engineer',
      charter: charter(),
    });
    expect(dflt.sandbox).toEqual({ provider: 'sandbox-docker', source: 'machine default' });
    expect(dflt.codingAgent).toEqual({ name: 'claude', source: 'machine default' });
    expect(dflt.line).toContain('Sandbox: sandbox-docker');
    expect(dflt.line).toContain('Coding agent: claude');
  });

  it('the built-in coder is labelled, not shown as an ACP runner', async () => {
    const view = await resolveMissionRuntime(ports(), {
      personalityId: 'engineer',
      charter: charter({ provider: 'e2b', coding_agent: 'ethos' }),
    });
    expect(view.codingAgent).toEqual({ name: 'ethos', source: 'charter' });
    expect(view.line).toContain('Coding agent: ethos (built-in, runs as an Ethos turn)');
  });

  it('no sandbox provider anywhere says none, not an invented one', async () => {
    const view = await resolveMissionRuntime(
      ports({ defaultSandboxProvider: async () => undefined }),
      {
        personalityId: 'engineer',
        charter: charter(),
      },
    );
    expect(view.sandbox).toEqual({ provider: null, source: 'none' });
    expect(view.line).toContain('Sandbox: none');
  });

  it('a missing judge shows "none — rubric items go to you"', async () => {
    const view = await resolveMissionRuntime(ports({ judge: async () => null }), {
      personalityId: 'engineer',
      charter: charter(),
    });
    expect(view.judge).toBeNull();
    expect(JUDGE_NONE_TEXT).toBe('none — rubric items go to you');
    expect(view.line).toContain(`Judge: ${JUDGE_NONE_TEXT}`);
  });

  it('a judge shows alias and family', async () => {
    const view = await resolveMissionRuntime(ports(), {
      personalityId: 'engineer',
      charter: charter(),
    });
    expect(view.line).toBe(
      'Model: claude-opus-4 (from Engineer) · Sandbox: sandbox-docker · Coding agent: claude · Judge: gpt-judge (openai)',
    );
    expect(renderRunsOnLine(view)).toBe(view.line);
  });

  it('a git grant adds where the code lands to the line; no git grant leaves the line as it was', async () => {
    const withGit = await resolveMissionRuntime(ports(), {
      personalityId: 'engineer',
      charter: { ...charter(), grant: { git: { remote: '/srv/git/app.git' } } },
    });
    expect(withGit.codeAt).toBe('/srv/git/app.git');
    expect(withGit.line).toBe(
      'Model: claude-opus-4 (from Engineer) · Sandbox: sandbox-docker · Coding agent: claude · Judge: gpt-judge (openai) · Code: /srv/git/app.git (clone it to see the code)',
    );
    expect(renderRunsOnLine(withGit)).toBe(withGit.line);
    const none = await resolveMissionRuntime(ports(), {
      personalityId: 'engineer',
      charter: { ...charter(), grant: { github: { org: 'acme', repos: ['app'] } } },
    });
    expect(none.codeAt).toBeNull();
    expect(none.line).not.toContain('Code:');
  });

  it('a spend grant shows what one goal may spend, and whether the charter set it', async () => {
    const dflt = await resolveMissionRuntime(ports(), {
      personalityId: 'engineer',
      charter: { ...charter(), grant: { spend: { usd_per_day: 10 } } },
    });
    expect(dflt.goalCap).toEqual({ usd: 3, source: 'default' });
    expect(dflt.line).toContain(' · Goal cap: $3 (default; set `grant.spend.usd_per_goal`)');
    const set = await resolveMissionRuntime(ports(), {
      personalityId: 'engineer',
      charter: { ...charter(), grant: { spend: { usd_per_day: 10, usd_per_goal: 5 } } },
    });
    expect(set.goalCap).toEqual({ usd: 5, source: 'charter' });
    expect(set.line).toContain(' · Goal cap: $5');
    expect(set.line).not.toContain('default');
    expect(renderRunsOnLine(set)).toBe(set.line);
    const none = await resolveMissionRuntime(ports(), {
      personalityId: 'engineer',
      charter: charter(),
    });
    expect(none.goalCap).toBeNull();
    expect(none.line).not.toContain('Goal cap');
  });

  it('a workspace folder says the code is live in it, and wins over the git remote line', async () => {
    const withFolder = await resolveMissionRuntime(ports(), {
      personalityId: 'engineer',
      charter: {
        workspace: { provider: 'docker', coding_agent: 'ethos', folder: '~/ethos-work/auth' },
        grant: { git: { remote: '/srv/git/app.git' } },
      },
    });
    expect(withFolder.codeFolder).toBe('~/ethos-work/auth');
    expect(withFolder.codeAt).toBe('/srv/git/app.git');
    expect(withFolder.line).toContain(' · Code: ~/ethos-work/auth (live)');
    expect(withFolder.line).not.toContain('clone it to see the code');
    expect(renderRunsOnLine(withFolder)).toBe(withFolder.line);
    const plain = await resolveMissionRuntime(ports(), {
      personalityId: 'engineer',
      charter: charter(),
    });
    expect(plain.codeFolder).toBeNull();
  });

  it('is resolved live on every call, not cached', async () => {
    const judge = vi.fn(async () => null);
    const p = ports({ judge });
    await resolveMissionRuntime(p, { personalityId: 'engineer', charter: charter() });
    await resolveMissionRuntime(p, { personalityId: 'engineer', charter: charter() });
    expect(judge).toHaveBeenCalledTimes(2);
  });

  it('an unknown personality has no model to show and says so', async () => {
    const view = await resolveMissionRuntime(ports(), {
      personalityId: 'ghost',
      charter: charter(),
    });
    expect(view.model).toBeNull();
    expect(view.line).toContain('Model: unknown (personality "ghost" is not installed)');
  });
});

describe('level and mode labels', () => {
  it('say what a person reads, never L0-L4 or yolo', () => {
    expect(Object.values(LEVEL_LABELS).map((l) => l.label)).toEqual([
      'Plans only',
      'Opens pull requests',
      'Merges when checks are green',
      'Deploys, and rolls back',
      'Can create and spend, inside the cap',
    ]);
    expect(MODE_LABELS.standard.label).toBe('Asks you');
    expect(MODE_LABELS.yolo.label).toBe('Decides without asking');
    const text = [...Object.values(LEVEL_LABELS), ...Object.values(MODE_LABELS)]
      .flatMap((l) => [l.label, l.means])
      .join(' ');
    expect(text).not.toMatch(/\bL[0-4]\b|YOLO/i);
  });
});
