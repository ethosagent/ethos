// The cloud sandbox prompt note (plan 08 Wave 1, maintainer decision 2026-11-29: file tools
// stay on the host; this note explains the split). The sandbox twin of the ssh note
// (`createRemoteExecutionInjector`, compose-tools.ts): on a sandbox posture the exec tools run
// in the provider's workspace while the file tools run on THIS machine, and the model must know
// where the seam is.
//
// Honest about workload routing (`execution.sandbox.workloads`, sandbox-workload-router.ts):
// when not every kind is listed, the note says which work runs in the sandbox and what happens
// to the rest, from the router's own decision (`workloadFallbackOf`): it runs on the normal
// backend, or, when that backend would be this machine or is refused, it is refused. Static per
// personality (provider, its declared hibernate capability, the workloads and the seed dir all
// come from config), so the cached prompt prefix stays byte-identical across turns
// (packages/core/src/__tests__/prompt-prefix-stability.test.ts). Registered in compose-tools.ts
// only for a turn whose resolved posture is an unrefused `sandbox`. Pinned by
// `__tests__/sandbox-prompt-note.test.ts`.

import {
  type ContextInjector,
  type ExecutionPosture,
  type InjectionResult,
  type PromptContext,
  SANDBOX_WORKLOAD_KINDS,
  type SandboxCapabilities,
  type SandboxWorkloadKind,
} from '@ethosagent/types';
import type { SandboxRuntime } from './compose-sandbox';
import { type WorkloadFallback, workloadFallbackOf } from './sandbox-workload-router';

export interface SandboxNoteTarget {
  provider: string;
  hibernate: SandboxCapabilities['hibernate'];
  workloads: readonly SandboxWorkloadKind[];
  /** What the router does with an unlisted kind (`workloadFallbackOf`); default `normal`. */
  otherWork?: WorkloadFallback;
  /** Where the git seed checks the repo out (`seed.ts`), when seeding is configured. */
  seedDir?: string;
}

const KIND_LABEL: Record<SandboxWorkloadKind, string> = {
  goals: 'goal attempts',
  evals: 'eval cases',
  jobs: 'background jobs',
  chat: 'chat sessions',
};
const ORDER: readonly SandboxWorkloadKind[] = SANDBOX_WORKLOAD_KINDS;

function joinWords(words: string[]): string {
  if (words.length <= 1) return words.join('');
  return `${words.slice(0, -1).join(', ')} and ${words.at(-1)}`;
}

const HIBERNATE_TEXT: Record<SandboxCapabilities['hibernate'], string> = {
  memory:
    'The workspace hibernates when idle and wakes on the next command: files survive, and running processes survive too, because this provider keeps memory.',
  filesystem:
    'The workspace hibernates when idle and wakes on the next command: files survive but every process is stopped, so restart any server you need.',
  none: 'This provider cannot hibernate: when an idle workspace is reclaimed it does not survive: the next command may get an empty workspace.',
};

export function sandboxNoteContent(t: SandboxNoteTarget): string {
  const listed = ORDER.filter((k) => t.workloads.includes(k));
  const rest =
    t.otherWork === 'refused'
      ? "any other work's commands are refused, because this personality has no other sandboxed backend here."
      : 'every other turn runs these tools on its normal backend.';
  const scope =
    listed.length === ORDER.length
      ? ''
      : ` Only ${joinWords(listed.map((k) => KIND_LABEL[k]))} run there; ${rest}`;
  const root = t.seedDir
    ? `Commands start in the workspace, where the repository is checked out at \`${t.seedDir}\`; pass an explicit \`cwd\` (a path INSIDE the sandbox) to work elsewhere.`
    : "Commands start in the provider's default working directory inside the sandbox; an explicit `cwd` is a path INSIDE the sandbox.";
  return [
    '## Cloud sandbox execution',
    `Your \`terminal\`, \`run_code\`, \`run_tests\` and \`lint\` tools run in a cloud sandbox from the \`${t.provider}\` provider, not on this machine.${scope}`,
    'Your file tools (`read_file`, `write_file`, `patch_file`, `list_directory`, `search_files`) stay on THIS machine. The two filesystems are separate: a file you write with `write_file` does not exist in the sandbox, and a file a sandbox command creates cannot be read with `read_file`.',
    'Bytes move between them only through explicit commands: print a file with `cat` in `terminal` to read it, write one with a heredoc (`cat > path <<EOF`) to create it, or let the configured git seed check the repository out. Never assume a shared path.',
    root,
    HIBERNATE_TEXT[t.hibernate],
    '`process_*` (background processes) is not routed to a cloud sandbox and will refuse.',
  ].join('\n');
}

/**
 * The injector compose-tools registers: it reads the SAME turn resolution the exec tools use
 * (`ExecutionRouting.resolveTurn`), so the note appears exactly when a turn's posture is an
 * unrefused `sandbox` with a built backend, and never for local, docker, ssh or a refusal.
 */
export function sandboxNoteInjector(
  routing: {
    resolveTurn(id: string): Promise<{ backend?: unknown; posture: ExecutionPosture } | undefined>;
  },
  runtime: Pick<SandboxRuntime, 'capabilitiesOf' | 'workloads' | 'seedDir'>,
): ContextInjector {
  return {
    id: 'sandbox-execution',
    priority: 30,
    shouldInject: (ctx: PromptContext) => ctx.personalityId !== undefined,
    async inject(ctx: PromptContext): Promise<InjectionResult | null> {
      if (ctx.personalityId === undefined) return null;
      const turn = await routing.resolveTurn(ctx.personalityId);
      const p = turn?.posture;
      if (!turn?.backend || p?.backend !== 'sandbox' || p.sandboxRefused || !p.sandboxProvider) {
        return null;
      }
      const caps = runtime.capabilitiesOf(p.sandboxProvider);
      if (!caps) return null;
      const otherWork = workloadFallbackOf(turn.backend);
      return {
        content: sandboxNoteContent({
          provider: p.sandboxProvider,
          hibernate: caps.hibernate,
          workloads: runtime.workloads,
          ...(otherWork !== undefined ? { otherWork } : {}),
          ...(runtime.seedDir !== undefined ? { seedDir: runtime.seedDir } : {}),
        }),
      };
    },
  };
}
