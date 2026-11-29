// SandboxExecutionBackend (plan 07 D2/D7/D8, plan 08): an `ExecutionBackend`
// over one `SandboxLifecycleManager`. It never calls a provider itself.
//
//   - `exec` needs `ExecOpts.workspaceKey` (`deriveWorkspaceKey`); without
//     one it throws `SandboxWorkspaceRequiredError`, never a shared box.
//   - Operator env bindings (`execution.sandbox.env.<NAME>: <SecretRef>`)
//     are resolved per exec and reach only that exec; its output is scrubbed
//     (`createInjectedScrubber`, src/secret-scrub.ts). A missing ref refuses,
//     naming the ref.
//   - The manager restores lazily inside `exec`; a restore/recreate note is
//     prefixed to that one tool result.
//   - `dispose()` hibernates every held box and destroys none, so a routine
//     restart keeps every workspace. Pinned by `__tests__/backend.test.ts`.

import type {
  EgressPlan,
  ExecChunk,
  ExecOpts,
  ExecSession,
  ExecutionBackend,
  MountSpec,
  PersonalityConfig,
  SandboxAttestation,
  SecretsResolver,
} from '@ethosagent/types';
import { SandboxSecretMissingError, SandboxWorkspaceRequiredError } from './errors';
import type { SandboxLifecycleManager } from './manager';
import { createInjectedScrubber, prepareSecrets, scrubInjected } from './secret-scrub';

export interface SandboxBackendOptions {
  manager: SandboxLifecycleManager;
  /** `NAME → SecretRef`, operator config only. */
  env?: Record<string, string>;
  secrets?: SecretsResolver;
  name?: string;
  /** The goal run lease for a workspace key, when a goal holds it. */
  holderFor?: (workspaceKey: string) => string | undefined;
  /** The egress plan for the exec's personality (`egressPlan`, src/egress.ts); absent → the manager's spec. */
  egressFor?: (personality: PersonalityConfig | undefined) => EgressPlan;
  /** Budget for `dispose()`'s hibernate-all. Default 60 s. */
  disposeBudgetMs?: number;
  /** Times the activity feed's `exec-end.durationMs`; default `Date.now`. */
  clock?: () => number;
}

export class SandboxExecutionBackend implements ExecutionBackend {
  readonly name: string;

  constructor(private readonly opts: SandboxBackendOptions) {
    this.name = opts.name ?? 'sandbox';
  }

  isRemote(): boolean {
    return true;
  }

  isAvailable(): Promise<boolean> {
    return this.opts.manager.isAvailable();
  }

  exec(cmd: string, opts: ExecOpts): AsyncIterable<ExecChunk> {
    const self = this;
    return (async function* () {
      const key = opts.workspaceKey;
      if (!key) throw new SandboxWorkspaceRequiredError();
      const bound = await self.resolveBindings();
      const secretBearing = Object.keys(bound).length > 0;
      const holder = self.opts.holderFor?.(key);
      const egress = self.opts.egressFor?.(opts.personality);
      const prepared = prepareSecrets(bound);
      // The activity feed (activity-feed.ts) sees only scrubbed text: the command and every
      // chunk below pass through the bound-secret scrub first; the feed adds `redactString`.
      const feed = self.opts.manager.activityRecorder;
      const now = self.opts.clock ?? Date.now;
      const t0 = now();
      // Output and end carry the exec-start's seq (the wire contract's `exec`); with one feed per
      // runtime that seq is global, so two execs never share it.
      const exec = feed.record(key, {
        kind: 'exec-start',
        command: scrubInjected(cmd, bound),
        workspaceKey: key,
      }).seq;
      let code = -1;
      try {
        const { note, chunks } = await self.opts.manager.exec(
          key,
          cmd,
          {
            env: { ...(opts.env ?? {}), ...bound },
            ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
            ...(opts.stdin !== undefined ? { stdin: opts.stdin } : {}),
            ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
            ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
          },
          {
            secretBearing,
            ...(holder !== undefined ? { holder } : {}),
            ...(egress !== undefined ? { egress } : {}),
          },
        );
        if (note) yield { stream: 'stdout', data: `${note}\n` } as const;
        const out = createInjectedScrubber(prepared);
        const err = createInjectedScrubber(prepared);
        const emit = (stream: 'stdout' | 'stderr', data: string) => {
          if (data) feed.record(key, { kind: 'exec-chunk', exec, stream, data });
          return data;
        };
        for await (const c of chunks) {
          if (c.stream === 'exit') {
            const restOut = emit('stdout', out.flush());
            const restErr = emit('stderr', err.flush());
            if (restOut) yield { stream: 'stdout', data: restOut } as const;
            if (restErr) yield { stream: 'stderr', data: restErr } as const;
            code = c.code;
            yield c;
            continue;
          }
          const data = emit(c.stream, (c.stream === 'stdout' ? out : err).push(c.data));
          if (data) yield { stream: c.stream, data };
        }
      } finally {
        feed.record(key, { kind: 'exec-end', exec, code, durationMs: now() - t0 });
      }
    })();
  }

  spawnSession(personalityId: string): ExecSession {
    return {
      personalityId,
      exec: (cmd, o) => this.exec(cmd, o ?? {}),
      // The box's lifecycle belongs to the manager, not to a session.
      dispose: async () => undefined,
    };
  }

  mountsFor(_personality: PersonalityConfig): MountSpec[] {
    return [];
  }

  async dispose(): Promise<void> {
    await this.opts.manager.hibernateAll('dispose', this.opts.disposeBudgetMs);
  }

  attest(): SandboxAttestation {
    // Honest defaults: the box is remote, so no host path and no host docker
    // socket can be in it. Everything else is the provider's to claim.
    return {
      readonlyRootFs: false,
      noHostMounts: true,
      egressControlled: this.opts.manager.egressControlled,
      noDockerSocket: true,
      nonRoot: false,
      noPrivileged: false,
      noCapAdd: false,
      capDropAll: false,
      noNewPrivs: false,
    };
  }

  private async resolveBindings(): Promise<Record<string, string>> {
    const entries = await Promise.all(
      Object.entries(this.opts.env ?? {}).map(async ([name, ref]) => {
        const value = await this.opts.secrets?.get(ref);
        if (value === null || value === undefined) throw new SandboxSecretMissingError(name, ref);
        return [name, value] as const;
      }),
    );
    return Object.fromEntries(entries);
  }
}
