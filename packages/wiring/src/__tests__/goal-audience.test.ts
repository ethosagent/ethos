// plan personality-memory-boundary step 5 — a goal's room audience, derived
// from `Goal.origin` at run time (no column).

import { privateChatSetFrom } from '@ethosagent/core';
import { describe, expect, it } from 'vitest';
import { createGoalAttempt } from '../goal-attempt';
import { goalRoomAudience, goalToolsetExclude } from '../goal-audience';

describe('goalRoomAudience', () => {
  it('web and cli goals are private', () => {
    expect(goalRoomAudience('web')).toBe('private');
    expect(goalRoomAudience('cli')).toBe('private');
  });

  it('a goal set in a group chat runs shared', () => {
    expect(goalRoomAudience('telegram:-100200')).toBe('shared');
    expect(goalRoomAudience('slack:C0GROUP')).toBe('shared');
  });

  it('a goal set in a provable DM runs private', () => {
    expect(goalRoomAudience('telegram:12345')).toBe('private');
    expect(goalRoomAudience('whatsapp:4415550100@s.whatsapp.net')).toBe('private');
  });

  it('splits at the first colon, so a chat id may contain more', () => {
    expect(goalRoomAudience('whatsapp:1203630@g.us')).toBe('shared');
    expect(goalRoomAudience('web:abc:def')).toBe('private');
  });

  it('Discord and email origins cannot be classified and fail closed', () => {
    expect(goalRoomAudience('discord:99')).toBe('shared');
    expect(goalRoomAudience('email:a@b.c')).toBe('shared');
  });

  it('a listed trusted room is private', () => {
    expect(goalRoomAudience('discord:99', privateChatSetFrom({ discord: ['99'] }))).toBe('private');
  });

  it('anything unrecognised is shared', () => {
    expect(goalRoomAudience('')).toBe('shared');
    expect(goalRoomAudience('mystery')).toBe('shared');
  });
});

// MSN-002: a mission goal attempt (origin `mission:<id>`) reads no personality memory, whatever
// its audience derives to. Enforcer: `createGoalAttempt` (../goal-attempt.ts) sets skipMemoryPrefetch.
describe('createGoalAttempt skipMemoryPrefetch', () => {
  const run = (origin: string): Record<string, unknown> => {
    let seen: Record<string, unknown> = {};
    const attempt = createGoalAttempt({
      loop: {
        run: (_t, opts) => {
          seen = { ...opts };
          return (async function* () {})();
        },
      },
      personalities: { get: () => undefined },
      privateChats: privateChatSetFrom({}),
      toolset: (_o, base) => base,
    });
    attempt('goal:g1', 'go', { origin, abortSignal: new AbortController().signal });
    return seen;
  };

  it('is set for a mission origin', () => {
    expect(run('mission:m1').skipMemoryPrefetch).toBe(true);
  });

  it('is not set for a web origin', () => {
    expect(run('web').skipMemoryPrefetch).toBeUndefined();
  });

  // A mission's repo is the box, not the host cwd: no host AGENTS.md / CLAUDE.md in the prompt.
  // Enforcer: `createGoalAttempt` sets skipProjectContext; core skips the file-context injector.
  it('skips the host project context for a mission origin only', () => {
    expect(run('mission:m1').skipProjectContext).toBe(true);
    expect(run('web').skipProjectContext).toBeUndefined();
  });
});

// Security review L3: "a mission goal's toolset never lists the host file tools" must hold for a
// personality that declares no toolset too. Enforcer: `createGoalAttempt` passes them as `toolsetExclude`.
describe('createGoalAttempt host file tools for a mission goal', () => {
  const HOST_FS = ['read_file', 'write_file', 'patch_file', 'search_files', 'world_export'];
  const run = (origin: string, toolset: string[] | undefined): Record<string, unknown> => {
    let seen: Record<string, unknown> = {};
    const attempt = createGoalAttempt({
      loop: {
        run: (_t, opts) => {
          seen = { ...opts };
          return (async function* () {})();
        },
      },
      personalities: { get: () => ({ id: 'p1', toolset }) as never },
      privateChats: privateChatSetFrom({}),
      toolset: (o, base) => (o?.startsWith('mission:') ? [...(base ?? []), 'git_push'] : base),
    });
    attempt('goal:g1', 'go', {
      origin,
      personalityId: 'p1',
      abortSignal: new AbortController().signal,
    });
    return seen;
  };

  it('excludes them when the personality declares no toolset', () => {
    expect(run('mission:m1', undefined).toolsetExclude).toEqual(expect.arrayContaining(HOST_FS));
  });

  it('excludes them when it declares one, and keeps the channel exclusions', () => {
    const seen = run('mission:m1', ['read_file', 'terminal']);
    expect(seen.toolsetExclude).toEqual(expect.arrayContaining([...HOST_FS, 'emit_card']));
  });

  it('leaves a non-mission goal alone', () => {
    expect(run('web', undefined).toolsetExclude).toBeUndefined();
  });
});

// A goal turn has no viewer for a card: `emit_card` answers on a channel surface only when the
// turn's `origin` names one (`surfaceOf`, extensions/tools-ui/src/ui-platform.ts), so a goal run
// that carries a channel origin must not be offered the UI tools. `ToolContext` is a frozen
// Tool-contract surface (ARCHITECTURE.md section VII), so the exclusion is made at the run site.
describe('goalToolsetExclude', () => {
  it('excludes the UI card tools for a channel origin', () => {
    expect(goalToolsetExclude('telegram:12345')).toEqual(['emit_card', 'render_ui']);
    expect(goalToolsetExclude('slack:C0GROUP')).toEqual(['emit_card', 'render_ui']);
  });

  it('leaves web and cli goals alone', () => {
    expect(goalToolsetExclude('web')).toBeUndefined();
    expect(goalToolsetExclude('cli')).toBeUndefined();
    expect(goalToolsetExclude(undefined)).toBeUndefined();
  });
});
