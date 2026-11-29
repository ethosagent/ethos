// The read side of `sandbox_inspect` (plan 08 Task 1.5.2): a read-only peek
// into another workspace through its lifecycle manager. The tool
// (extensions/tools-sandbox) validates the arguments and renders every
// command from a fixed template (`argv.ts` there); wiring checks who may see
// the key (packages/wiring/src/sandbox-inspect.ts). This module only runs
// what it is handed:
//
//   - Through `SandboxLifecycleManager.withReadLease` (manager.ts): the read
//     counts as in flight, so a hibernate or destroy of the key waits for it;
//     it never creates or writes `lastExecAt`. It does NOT wait for the goal's
//     own exec: two reads of one box may interleave (a limitation). Pinned by
//     `__tests__/inspector.test.ts`.
//   - The provider is reached only as `exec` and `readFile` on the lease's box
//     (read-lease.ts); `__tests__/single-owner.test.ts` pins that this file
//     names no other provider method.
//   - No wake unless asked. A row that is not `running` answers from the
//     ledger row and the activity feed with no provider call. With `wake`, a
//     `hibernated` row is restored once inside the lease's own lane step, and
//     a `goal:` key the lease woke is parked again after the read
//     (`withReadLease`'s `wake` option), so the inspector never keeps the
//     process holder on a goal's workspace.
//   - The exec env is empty: an inspect binds no secret. Output is scrubbed
//     with the bound secrets (`execution.sandbox.env`, `resolveBoundValues`
//     once per call) and `redactString` (`preparedScrub`, secret-scrub.ts).

import type { ExecChunk, SecretsResolver } from '@ethosagent/types';
import type { SandboxActivityEvent } from './activity-feed';
import type { SandboxLifecycleManager } from './manager';
import type { SandboxReadBox } from './read-lease';
import { preparedScrub, resolveBoundValues } from './secret-scrub';

/** A path check run in the box first (`realpath -e -- <path>`), then judged on the host. */
export interface InspectResolve {
  command: string;
  /** True when the resolved absolute path may be read. */
  accept(resolved: string): boolean;
}

/** A read-only probe run before the command; a non-null verdict refuses it (the git filter check). */
export interface InspectGuard {
  command: string;
  verdict(code: number, stdout: string): string | null;
}

export type InspectAction =
  | { type: 'activity'; lines: number }
  | {
      type: 'exec';
      command: string;
      resolve?: InspectResolve;
      guard?: InspectGuard;
      maxChars: number;
      /** Lines kept before the output is cut (`truncated`); `ls` sets it. */
      maxLines?: number;
    }
  | { type: 'read'; path: string; resolve: InspectResolve; maxBytes: number };

export type InspectOutcome =
  | { status: 'ok'; text: string; code?: number; truncated: boolean }
  /** The box is not running (and was not woken): the ledger row and recent activity. */
  | { status: 'asleep'; text: string }
  /** The key has no ledger row on this manager. */
  | { status: 'not-found' }
  | { status: 'refused'; reason: string };

export interface SandboxInspector {
  inspect(
    manager: SandboxLifecycleManager,
    key: string,
    action: InspectAction,
    opts: { wake: boolean },
  ): Promise<InspectOutcome>;
}

export interface SandboxInspectorOptions {
  /** `NAME → SecretRef` (`SandboxRuntime.boundEnv`): the values every exec may carry. */
  env: Readonly<Record<string, string>>;
  secrets: SecretsResolver;
}

/** Recent activity lines an `asleep` answer carries. */
export const ASLEEP_ACTIVITY_LINES = 20;
const RESOLVE_MAX_CHARS = 4096;

const iso = (ms: number | null) => (ms === null ? 'none' : new Date(ms).toISOString());

/** The feed as plain text, one event per line (output lines as they were). */
export function formatActivity(events: readonly SandboxActivityEvent[]): string {
  return events
    .map((e) => {
      switch (e.kind) {
        case 'exec-start':
          return `$ ${e.command}\n`;
        case 'exec-chunk':
          return e.stream === 'stderr' ? `! ${e.data}` : e.data;
        case 'exec-end':
          return `(exit ${e.code}, ${e.durationMs} ms)\n`;
        case 'restored':
          return `· restored (${e.mode})\n`;
        case 'hibernated':
          return `· hibernated (${e.reason}, ${e.performed})\n`;
        case 'destroyed':
        case 'lost':
          return `· ${e.kind} (${e.reason})\n`;
        case 'seed':
          return `· ${e.step} ${e.ok ? 'ok' : 'failed'}\n`;
        default:
          return `· ${e.kind}\n`;
      }
    })
    .map((line) => (line.endsWith('\n') ? line : `${line}\n`))
    .join('');
}

/** The text through the `max`-th newline, or null when the text has no more than `max` lines. */
function cutLines(text: string, max: number): string | null {
  let at = -1;
  for (let i = 0; i < max; i++) {
    at = text.indexOf('\n', at + 1);
    if (at < 0) return null;
  }
  return at + 1 < text.length ? text.slice(0, at + 1) : null;
}

/** Output up to `maxChars` (and `maxLines`); `code` only when the exit was seen before a cut. */
async function collect(
  chunks: AsyncIterable<ExecChunk>,
  maxChars: number,
  maxLines?: number,
): Promise<{ text: string; code?: number; truncated: boolean }> {
  let text = '';
  for await (const c of chunks) {
    if (c.stream === 'exit') return { text, code: c.code, truncated: false };
    text += c.data;
    const cut = maxLines === undefined ? null : cutLines(text, maxLines);
    if (cut !== null) return { text: cut.slice(0, maxChars), truncated: true };
    if (text.length > maxChars) return { text: text.slice(0, maxChars), truncated: true };
  }
  return { text, truncated: false };
}

/** UTF-8 text, or null for binary (a NUL byte, or bytes that do not decode). */
function decodeText(bytes: Uint8Array): string | null {
  if (bytes.includes(0)) return null;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

const refusedWith = (reason: string): InspectOutcome => ({ status: 'refused', reason });

export function createSandboxInspector(opts: SandboxInspectorOptions): SandboxInspector {
  const summary = (m: SandboxLifecycleManager, key: string): string => {
    const row = m.row(key);
    if (!row) return `workspace ${key}: no workspace\n`;
    const recent = formatActivity(m.activity.tail(key, ASLEEP_ACTIVITY_LINES));
    return [
      `workspace ${key} is ${row.state} on ${row.provider} (not woken; wake: true reads it)`,
      `last exec: ${iso(row.lastExecAt)}; active: ${Math.round(m.activeSeconds(key))} s; ` +
        `cost: $${m.workspaceCostUsd(key).toFixed(4)}; retain until: ${iso(row.retainUntil)}`,
      recent ? `recent activity:\n${recent}` : 'recent activity: none in this process',
    ].join('\n');
  };

  function read(
    m: SandboxLifecycleManager,
    key: string,
    action: Exclude<InspectAction, { type: 'activity' }>,
    wake: boolean,
  ): Promise<InspectOutcome> {
    const run = async ({ box }: SandboxReadBox): Promise<InspectOutcome> => {
      if (!box) return { status: 'asleep', text: summary(m, key) };
      let target = action.type === 'read' ? action.path : '';
      if (action.resolve) {
        const r = await collect(box.exec(action.resolve.command, { env: {} }), RESOLVE_MAX_CHARS);
        const resolved = r.text.trim();
        if (r.code !== 0 || resolved === '') return refusedWith('no such path');
        if (!action.resolve.accept(resolved)) {
          return refusedWith('the path resolves outside the workspace');
        }
        target = resolved;
      }
      if (action.type === 'exec' && action.guard) {
        const g = await collect(box.exec(action.guard.command, { env: {} }), RESOLVE_MAX_CHARS);
        const refusal = action.guard.verdict(g.code ?? -1, g.text);
        if (refusal) return refusedWith(refusal);
      }
      if (action.type === 'exec') {
        const out = box.exec(action.command, { env: {} });
        return { status: 'ok', ...(await collect(out, action.maxChars, action.maxLines)) };
      }
      const bytes = await box.readFile(target);
      // Never cut inside a UTF-8 sequence: back off while the first dropped byte is a continuation.
      let end = Math.min(bytes.length, action.maxBytes);
      while (end > 0 && end < bytes.length && ((bytes[end] ?? 0) & 0xc0) === 0x80) end--;
      const text = decodeText(bytes.subarray(0, end));
      if (text === null) return refusedWith('binary file; not shown');
      return { status: 'ok', text, truncated: bytes.length > action.maxBytes };
    };
    return m.withReadLease(key, run, { wake });
  }

  return {
    async inspect(m, key, action, { wake }) {
      let out: InspectOutcome;
      if (action.type === 'activity') {
        out = {
          status: 'ok',
          text: formatActivity(m.activity.tail(key, action.lines)),
          truncated: false,
        };
      } else {
        const row = m.row(key);
        if (!row) return { status: 'not-found' };
        if (row.state !== 'running' && !(wake && row.state === 'hibernated')) {
          out = { status: 'asleep', text: summary(m, key) };
        } else {
          try {
            out = await read(m, key, action, wake);
          } catch (err) {
            out = refusedWith(`read failed: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
      }
      // Every answer, the activity op included, leaves through one scrub prepared for this call.
      const scrub = preparedScrub(await resolveBoundValues(opts.env, opts.secrets));
      if (out.status === 'refused') return { ...out, reason: scrub(out.reason) };
      if (out.status === 'not-found') return out;
      return { ...out, text: scrub(out.text) };
    },
  };
}
