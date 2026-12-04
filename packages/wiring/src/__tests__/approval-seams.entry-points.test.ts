import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  DefaultHookRegistry,
  DefaultPersonalityRegistry,
  DefaultToolRegistry,
} from '@ethosagent/core';
import { createMeetingTools } from '@ethosagent/tools-meeting';
import { describe, expect, it } from 'vitest';
import { createApprovalDangerPredicate, registerToolApprovalLookup } from '../approval-seams';
import { PASSTHROUGH_METER } from './helpers/usage-test-kit';

const splitModules = (dir: string, pattern: RegExp): string[] =>
  readdirSync(dir)
    .filter((f) => pattern.test(f))
    .sort();

describe('entry-point wiring', () => {
  // The regression this guards: all three surfaces used to call
  // `createDangerPredicate()` with no arguments, which pinned every
  // personality to `manual` and made `denyRules` / `approvalMode` inert.
  const ROOT = join(import.meta.dirname, '..', '..', '..', '..');
  const ENTRY_POINTS = [
    'apps/ethos/src/commands/serve.ts',
    'apps/ethos/src/commands/gateway.ts',
    'apps/desktop/src/main/serve.ts',
  ];

  // `ethos serve` and `ethos gateway start` keep their entry points in
  // commands/serve.ts and commands/gateway.ts but their seams in modules split
  // out of them, so the "source" of each is all of them: serve.ts, every
  // serve-*.ts and _shared.ts; gateway.ts and every gateway-*.ts. That is a
  // superset of SERVE_SOURCE_FILES / GATEWAY_SOURCE_FILES in
  // apps/ethos/src/commands/__tests__/ (the apps-side lists; a wiring test
  // does not import from apps).
  const readEntry = (relPath: string): string => {
    const dir = join(ROOT, 'apps/ethos/src/commands');
    const files =
      relPath === 'apps/ethos/src/commands/serve.ts'
        ? ['serve.ts', ...splitModules(dir, /^serve-.+\.ts$/), '_shared.ts']
        : relPath === 'apps/ethos/src/commands/gateway.ts'
          ? ['gateway.ts', ...splitModules(dir, /^gateway-.+\.ts$/)]
          : null;
    if (!files) return readFileSync(join(ROOT, relPath), 'utf-8');
    return files.map((f) => readFileSync(join(dir, f), 'utf-8')).join('\n');
  };

  it.each(ENTRY_POINTS)('%s builds its danger predicate with the seams', (relPath) => {
    const src = readEntry(relPath);
    expect(src).toContain('createApprovalDangerPredicate({');
    expect(src).not.toMatch(/createDangerPredicate\(\s*\)/);
  });

  // Every surface that CAN prompt must flag the always-ask set. Checked at the
  // source because the value only matters at the construction site — a predicate
  // built without it is silently ungated, with no runtime signal.
  it.each(ENTRY_POINTS)('%s passes APPROVAL_SURFACE_ALWAYS_ASK', (relPath) => {
    const src = readEntry(relPath);
    expect(src).toContain('alwaysAsk: APPROVAL_SURFACE_ALWAYS_ASK');
  });

  // `Tool.requiresApproval` reaches the predicate through the loop's hook
  // registry (`registerToolApprovalLookup`, called by `buildInfrastructure`
  // where the registry is created), so every surface that builds its predicate
  // over that registry gates a flagged tool without forwarding anything.
  it('meet_join is flagged on every approval surface', async () => {
    const hooks = new DefaultHookRegistry();
    const tools = new DefaultToolRegistry();
    for (const tool of createMeetingTools()) tools.register(tool);
    registerToolApprovalLookup(hooks, (name) => tools.get(name)?.requiresApproval === true);
    const danger = createApprovalDangerPredicate({
      hooks: [hooks],
      personalities: new DefaultPersonalityRegistry(),
      getProvider: async () => {
        throw new Error('no provider in this test');
      },
      model: 'stub',
      executionPostureFor: () => undefined,
      usageMeter: PASSTHROUGH_METER,
    });
    const call = { sessionId: 's', toolCallId: 'tc', args: {} };
    expect(await danger({ ...call, toolName: 'meet_join' })).toBe(
      'meet_join requires explicit approval',
    );
    expect(await danger({ ...call, toolName: 'read_file' })).toBeNull();
  });

  // A team loop has its own hook registry and tool registry (its own
  // `createAgentLoop`), so the predicate built over ITS hooks, not the main
  // loop's, is the one that sees a tool registered only there.
  it("a team loop's predicate flags a requiresApproval tool only its registry holds", async () => {
    const build = (hooks: DefaultHookRegistry) =>
      createApprovalDangerPredicate({
        hooks: [hooks],
        personalities: new DefaultPersonalityRegistry(),
        getProvider: async () => {
          throw new Error('no provider in this test');
        },
        model: 'stub',
        executionPostureFor: () => undefined,
        usageMeter: PASSTHROUGH_METER,
      });
    const mainHooks = new DefaultHookRegistry();
    const mainTools = new DefaultToolRegistry();
    registerToolApprovalLookup(mainHooks, (name) => mainTools.get(name)?.requiresApproval === true);
    const teamHooks = new DefaultHookRegistry();
    const teamTools = new DefaultToolRegistry();
    for (const tool of createMeetingTools()) teamTools.register(tool);
    registerToolApprovalLookup(teamHooks, (name) => teamTools.get(name)?.requiresApproval === true);

    const call = { sessionId: 's', toolCallId: 'tc', args: {}, toolName: 'meet_join' };
    expect(await build(teamHooks)(call)).toBe('meet_join requires explicit approval');
    expect(await build(mainHooks)(call)).toBeNull();
  });

  it('build-infrastructure registers the lookup beside the tool registry it creates', () => {
    const src = readFileSync(join(ROOT, 'packages/wiring/src/build-infrastructure.ts'), 'utf-8');
    expect(src).toContain('registerToolApprovalLookup(hooks,');
  });
});
