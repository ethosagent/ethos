// Task 2.1 (plan missions, risk "tool census"): every tool a fully built registry holds has an
// entry in the mission tool-meta table, so a new tool cannot reach a mission goal unclassified
// (`decideMissionCall` refuses `tool_unclassified`; enforcer extensions/mission-runner/src/act/tool-meta.ts).
// Composes the registry the way initiative-readonly-census.test.ts does: `createAgentLoop` under
// every profile plus the factories a host registers outside it.
//
// Not covered: MCP tools (`mcp__<server>__<tool>`) are named by the operator's servers; they are in
// no table and are refused by the same rule. Tools of `tools-missions` join the merged table in
// Task 2.5.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SQLiteGoalStore } from '@ethosagent/goal-store';
import { KanbanStore } from '@ethosagent/kanban-store';
import { MarkdownFileMemoryProvider } from '@ethosagent/memory-markdown';
import { SQLiteSessionStore } from '@ethosagent/session-sqlite';
import { createSkillReadTool } from '@ethosagent/skill-evolver';
import { FsStorage } from '@ethosagent/storage-fs';
import { createA2aTools } from '@ethosagent/tools-a2a';
import { createBrowserTakeoverTool, createBrowserTools } from '@ethosagent/tools-browser';
import { createCronTool } from '@ethosagent/tools-cron';
import { buildDebugTools } from '@ethosagent/tools-debug';
import { createDecideTool } from '@ethosagent/tools-decision';
import { createGoalTools } from '@ethosagent/tools-goals';
import {
  createInitiativeChatTools,
  createInitiativeLedgerTools,
  createInitiativeRecallTools,
  createRunClarifyTool,
} from '@ethosagent/tools-initiatives';
import { createKanbanTools } from '@ethosagent/tools-kanban';
import { createTeamMemoryTools } from '@ethosagent/tools-memory';
import { buildDashboardTools, dashboardSaveTool } from '@ethosagent/tools-ui';
import { createWatcherTools } from '@ethosagent/tools-watchers';
import { compose as composeWorld } from '@ethosagent/tools-world/compose';
import type { InitiativeLedgerPort, Tool, WiringContext } from '@ethosagent/types';
import type { WorldToolPort } from '@ethosagent/world-service';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAgentLoop, type WiringConfig, type WiringProfile } from '../index';
import { MISSION_TOOL_META } from '../mission-act-wiring';

/**
 * Classified names this census cannot construct, and why. Everything a host wires
 * from an in-process factory is built directly in `beforeAll` (see `buildHostWired`).
 */
const NOT_COMPOSED: Record<string, string> = {
  // `pr_merge`, `git_merge`, `deploy` and `rollback` ARE composed on the mission loop (compose-loop-missions.ts;
  // pinned by mission-merge-deploy-loop.test.ts). Their production ports are unbound (UNBOUND_*),
  // so they refuse with a code and record nothing until a host binds `ComposeMissionsDeps.ports`.
};

const PROFILES: WiringProfile[] = ['cli', 'tui', 'web', 'acp', 'mcp'];

/** The merged table the grant gate reads: `STATIC_TOOL_META` plus the mission tools' own entries. */
const META = MISSION_TOOL_META;

/**
 * Build, with in-memory or temp-dir dependencies, every factory a host wires
 * outside `createAgentLoop`. Construction only closes over its dependency, so the
 * collaborators that are never called while listing tools (watcher manager, cron
 * scheduler, dashboard store, clarify bridge, decide fn, ledger port) are inert
 * `{}` stand-ins; the stores are real, over the temp dir.
 */
function buildHostWired(dataDir: string): { tools: Tool[]; close: () => void } {
  const storage = new FsStorage();
  const memory = new MarkdownFileMemoryProvider({ dir: join(dataDir, 'team'), storage });
  const session = new SQLiteSessionStore(join(dataDir, 'census-sessions.db'));
  const kanbanStore = new KanbanStore(join(dataDir, 'census-kanban.db'));
  const goalStore = new SQLiteGoalStore(join(dataDir, 'census-goals.db'));
  const inert = {} as never;
  const ledger = inert as InitiativeLedgerPort;
  const tools: Tool[] = [
    ...createWatcherTools(inert),
    // With `proposeChecks` deps the goal-internal `goal_propose_checks` is registered too (it is only
    // offered when goal verification is wired); the census must see it or it stays unclassified.
    ...createGoalTools(goalStore, undefined, undefined, {
      verification: inert,
      goals: goalStore,
      mode: () => 'optional',
      configuredDrivers: new Set<string>(),
    }),
    ...createKanbanTools({ store: kanbanStore }),
    ...createCronTool(inert),
    ...createTeamMemoryTools(memory),
    ...buildDashboardTools(inert),
    dashboardSaveTool as Tool,
    ...buildDebugTools({ sessionStore: session }),
    createDecideTool({ decide: inert }),
    createSkillReadTool({ storage, skillsDirs: [join(dataDir, 'skills')] }) as Tool,
    createBrowserTakeoverTool(inert) as Tool,
    ...createInitiativeLedgerTools(ledger, 'INI-1'),
    createRunClarifyTool(ledger, 'INI-1'),
    ...createInitiativeRecallTools(inert, 'census'),
    ...createInitiativeChatTools({ config: inert, ideas: () => ledger, recall: inert }),
    // World tools exist only under `world.enabled`, which this census does not turn on; the ten
    // are built over an inert port (construction closes over it) so each name is classified.
    ...composeWorld(inert as WiringContext, { port: inert as WorldToolPort }).tools,
  ];
  return {
    tools,
    close: () => {
      for (const s of [session, kanbanStore, goalStore])
        (s as unknown as { close(): void }).close();
    },
  };
}

describe('mission tool census (Task 2.1)', () => {
  let home: string;
  const tools = new Map<string, Tool>();
  const prevEnv: Record<string, string | undefined> = {};
  let closeStores: () => void = () => undefined;

  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), 'ethos-mission-census-'));
    const dataDir = join(home, '.ethos');
    mkdirSync(join(dataDir, 'personalities', 'open'), { recursive: true });
    writeFileSync(join(dataDir, 'personalities', 'open', 'config.yaml'), 'name: open\n');
    writeFileSync(join(dataDir, 'personalities', 'open', 'SOUL.md'), '# Core\nOpen.\n');
    writeFileSync(join(dataDir, 'personalities', 'open', 'toolset.yaml'), '- read_file\n');
    for (const key of ['HOME', 'ETHOS_STATE_DIR'] as const) prevEnv[key] = process.env[key];
    process.env.HOME = home;
    process.env.ETHOS_STATE_DIR = dataDir;
    const config: WiringConfig = {
      provider: 'ollama',
      model: 'offline-test',
      baseUrl: 'http://127.0.0.1:9',
      apiKey: 'sk-dummy',
      personality: 'open',
      memory: 'markdown',
    };
    for (const profile of PROFILES) {
      const runtime = await createAgentLoop(config, {
        dataDir,
        workingDir: home,
        disableDocker: true,
        // The web hosts' tool set: `apply_remedy` is opt-in (plan actionable-failures §4.8).
        remedyApply: true,
        profile,
      });
      try {
        for (const name of runtime.toolRegistry.toolNamesForPersonality({
          id: 'open',
          name: 'open',
        })) {
          const tool = runtime.toolRegistry.get(name);
          if (tool) tools.set(name, tool);
        }
      } finally {
        await runtime.dispose();
      }
    }
    const hostWired = buildHostWired(dataDir);
    closeStores = hostWired.close;
    for (const tool of [
      ...hostWired.tools,
      ...createBrowserTools({}),
      ...createA2aTools({} as Parameters<typeof createA2aTools>[0]),
    ]) {
      tools.set(tool.name, tool);
    }
  }, 240_000);

  afterAll(() => {
    closeStores();
    for (const [key, value] of Object.entries(prevEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(home, { recursive: true, force: true });
  });

  it('composes a real registry (the census is not silently blind)', () => {
    expect(tools.size).toBeGreaterThan(40);
    expect(tools.has('terminal')).toBe(true);
    expect(tools.has('read_file')).toBe(true);
  });

  it('every registered tool has a mission effect entry', () => {
    const missing = [...tools.keys()].filter((n) => !Object.hasOwn(META, n)).sort();
    expect(
      missing,
      'classify in extensions/mission-runner/src/act/tool-meta.ts (STATIC_TOOL_META): refuse by default; none only for a sandbox-local or read-only tool',
    ).toEqual([]);
  });

  it('every classified name exists (catches renames)', () => {
    const unknown = Object.keys(META)
      .filter((n) => !tools.has(n) && NOT_COMPOSED[n] === undefined)
      .sort();
    expect(unknown).toEqual([]);
  });

  it('NOT_COMPOSED has no stale entries', () => {
    expect(
      Object.keys(NOT_COMPOSED).filter((n) => tools.has(n) || !Object.hasOwn(META, n)),
    ).toEqual([]);
  });

  it('tools that run a shell command or leave the box are never plain `none`', () => {
    for (const name of ['run_tests', 'lint']) expect(META[name]?.effect, name).toBe('class');
    for (const name of ['memory_write', 'clarify', 'decide', 'think_deeper', 'web_extract']) {
      expect(META[name]?.effect, name).toBe('refuse');
    }
  });

  // G1: a tool that declares `capabilities.fs_reach` touches the HOST filesystem through
  // `ctx.scopedFs`, not the mission's box, so a mission goal may not call it. Enforcer:
  // STATIC_TOOL_META `host_fs` (act/tool-meta.ts).
  it('every tool with capabilities.fs_reach is a refusal in the mission table', () => {
    const reach = [...tools.values()]
      .filter((t) => t.capabilities?.fs_reach !== undefined)
      .map((t) => t.name)
      .sort();
    expect(reach.length).toBeGreaterThan(0);
    // No allowlist: the process tools read the HOST registry, so they are `host_process` refusals.
    const allowed = reach.filter((n) => META[n]?.effect !== 'refuse');
    expect(allowed, `fs_reach tools: ${reach.join(', ')}`).toEqual([]);
  });

  it('every process_* tool is refused host_process', () => {
    const names = [...tools.keys()].filter((n) => n.startsWith('process_'));
    expect(names.length).toBeGreaterThan(0);
    for (const n of names) expect(META[n], n).toEqual({ effect: 'refuse', code: 'host_process' });
  });

  // The tools a goal turn is told to call on its OWN goal (goal-runner prompts.ts): they take no goal
  // id (`goal_propose_checks` derives it from the plan session key, tools-goals goalIdFromPlanSession;
  // `goal_complete` only signals the runner), so a mission goal may call them. `goal_create` makes a
  // new goal and stays refused.
  it('the goal-internal tools a goal turn calls are `none`; goal_create stays refused', () => {
    for (const name of ['goal_propose_checks', 'goal_complete', 'goal_status']) {
      expect(tools.has(name), name).toBe(true);
      expect(META[name]?.effect, name).toBe('none');
    }
    expect(META.goal_create).toEqual({ effect: 'refuse', code: 'shared_state' });
  });

  it('apply_remedy and outbound tools are refused, never classed', () => {
    for (const name of ['apply_remedy', 'send_message', 'a2a_send']) {
      expect(META[name]?.effect, name).toBe('refuse');
    }
  });
});
