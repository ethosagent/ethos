// SandboxExecutionBackend (plan 07 D2/D7/D8, plan 08): an `ExecutionBackend`
// over one `SandboxLifecycleManager`. It never calls a provider itself.
//
//   - `exec` needs `ExecOpts.workspaceKey` (`deriveWorkspaceKey`); without
//     one it throws `SandboxWorkspaceRequiredError`, never a shared box.
//   - Operator env bindings (`execution.sandbox.env.<NAME>: <SecretRef>`)
//     are resolved per exec and reach only that exec; its output is scrubbed
//     (`createInjectedScrubber`, src/secret-scrub.ts). A missing ref refuses,
//     naming the ref.
//   - A proxied binding (`proxied`, plan 08 Wave 4) is resolved too, but only to scrub output: it
//     never enters exec env (the provider injects it outside the box, credential-proxy.ts) and
//     does not flip `secret_epoch`. Pinned by `__tests__/backend.test.ts` ("proxied").
//   - A tainted run (`runTainted`, wired to core's `runIsTainted` by compose-sandbox.ts) gets no
//     plain binding: once the run read untrusted output its later execs still run (the post-read
//     window does not pause a sandbox exec), so the plain env-bound values are withheld for the
//     rest of that run and the result says which (`withheldSecretsNote`); proxied ones still apply
//     and every value stays in the scrub set. A throwing check withholds. Pinned by
//     `__tests__/backend-taint.test.ts`.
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
  /** Names in `env` the provider injects outside the box (Wave 4): never in exec env. */
  proxied?: ReadonlySet<string>;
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
  /**
   * True when the exec runs inside a tool call of a run that has read untrusted output; then the
   * plain (non-proxied) bindings are withheld from it. Absent → bound as before (a backend built
   * outside a loop); throwing → withheld.
   */
  runTainted?: () => boolean;
}

/** The one-line note a tainted exec's result starts with: binding NAMES only, never values. */
export function withheldSecretsNote(names: readonly string[], proxiedApply: boolean): string {
  const base = `note: secrets ${names.join(', ')} were withheld from this command because this run read untrusted output`;
  return proxiedApply ? `${base}; proxied secrets still apply` : base;
}

/** `runTainted`'s answer, failing closed: a check that throws counts as tainted. */
function isTainted(check: (() => boolean) | undefined): boolean {
  if (!check) return false;
  try {
    return check();
  } catch {
    return true;
  }
}

/** A caller's env minus the proxied names, so a proxied name can never reach a box. */
function withoutProxied(
  env: Record<string, string>,
  proxied: ReadonlySet<string> | undefined,
): Record<string, string> {
  if (!proxied || proxied.size === 0) return env;
  return Object.fromEntries(Object.entries(env).filter(([name]) => !proxied.has(name)));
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
      // Every bound value is scrubbed (an upstream may echo a proxied header back);
      // only the env-bound ones reach the exec (plan 08 Task 4.2).
      const bound = await self.resolveBindings();
      const proxied = self.opts.proxied;
      const plain = withoutProxied(bound, proxied);
      const withheld = isTainted(self.opts.runTainted) ? Object.keys(plain) : [];
      const execBound = withheld.length > 0 ? {} : plain;
      // A withheld name is dropped from the caller's env too, so it cannot be passed back in.
      const callerEnv = withoutProxied(opts.env ?? {}, new Set([...(proxied ?? []), ...withheld]));
      const secretBearing = Object.keys(execBound).length > 0;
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
            env: { ...callerEnv, ...execBound },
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
        if (withheld.length > 0) {
          const text = withheldSecretsNote(withheld, (proxied?.size ?? 0) > 0);
          yield { stream: 'stdout', data: `${text}\n` } as const;
        }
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
