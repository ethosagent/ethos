import { type EthosConfig, ethosDir } from '@ethosagent/config';
import type {
  createMissionsSlashCommands,
  ExternalSlashCommands,
  TuiMissionsDeps,
} from '@ethosagent/tui';
import {
  AGENT_SHELL_ENV_VAR,
  type PersonalityRegistry,
  type Storage,
  TOOL_PROCESS_ENV_VAR,
} from '@ethosagent/types';
import {
  createMissionEnvironment,
  createStandaloneMissions,
  readMissionsSettings,
  type StandaloneMissions,
} from '@ethosagent/wiring';

// The `/missions` TUI commands (missions task 5.5) are built by `createMissionsSlashCommands`
// (apps/tui/src/missions-commands.ts); this file binds them to the chat process. `ActiveLoop` does
// not carry the loop's `MissionsRuntime`, so the commands open a standalone one, the runtime
// `ethos missions` uses (`createStandaloneMissions`): the same `missions.write.lock`, so a hosting
// gateway or serve process that ticks answers `missions_busy` instead of racing. It opens on first
// use and nothing opens while missions are off. LIMITATION: it is closed at process exit, not
// before. The constitution's `missions.enabled` is re-read per command: a disabled constitution
// answers with the "off" sentence rather than removing the command. `chat.ts` passes the result to
// `makeTuiSlashCommands` (tui-capabilities.ts). Pinned by `__tests__/tui-missions.test.ts`.

type TuiMissionsRuntime = TuiMissionsDeps['missions'];

/** The `/missions` commands for the chat process; `create` is `createMissionsSlashCommands` from the dynamically imported `@ethosagent/tui`. */
export function tuiMissionsCommands(
  loop: { personalities: PersonalityRegistry },
  storage: Storage,
  config: EthosConfig,
  create: typeof createMissionsSlashCommands,
): ExternalSlashCommands {
  let opened: Promise<StandaloneMissions> | undefined;
  const standalone = (): Promise<StandaloneMissions> => {
    opened ??= (async () => {
      const { getSecretsResolver } = await import('../wiring');
      const env = createMissionEnvironment({
        personalities: loop.personalities,
        config: async () => config,
        secrets: await getSecretsResolver(),
        stateDir: ethosDir(),
      });
      return createStandaloneMissions({
        storage,
        dataDir: ethosDir(),
        personalities: loop.personalities,
        probes: env.probes,
        defaultSandboxProvider: env.defaultSandboxProvider,
        config,
      });
    })();
    return opened;
  };
  const missions: TuiMissionsRuntime = {
    open: async () => (await standalone()).missions.open(),
    transition: async (...a) => (await standalone()).missions.transition(...a),
    openQuestions: async (...a) => (await standalone()).missions.openQuestions(...a),
    answerQuestion: async (...a) => (await standalone()).missions.answerQuestion(...a),
    undoAction: async (...a) => (await standalone()).missions.undoAction(...a),
  };
  return create(
    buildTuiMissionsDeps({
      runtime: { missions, personalities: loop.personalities },
      enabled: async () => (await readMissionsSettings(storage, ethosDir())).enabled === true,
      shellEnv: process.env,
    }),
  );
}

export function buildTuiMissionsDeps(deps: {
  runtime: {
    missions: TuiMissionsRuntime;
    personalities: { get(id: string): { name: string } | undefined };
  };
  /** `missions.enabled` from the constitution. */
  enabled: () => Promise<boolean>;
  /** The process environment the agent-shell guard reads; the caller passes `process.env`. */
  shellEnv: Readonly<Record<string, string | undefined>>;
}): TuiMissionsDeps {
  const { runtime, shellEnv } = deps;
  return {
    missions: runtime.missions,
    personalityName: (id) => runtime.personalities.get(id)?.name ?? null,
    enabled: deps.enabled,
    agentShell: shellEnv[AGENT_SHELL_ENV_VAR] === '1' || shellEnv[TOOL_PROCESS_ENV_VAR] === '1',
  };
}
