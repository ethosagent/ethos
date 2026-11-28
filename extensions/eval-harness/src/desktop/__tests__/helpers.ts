import { DefaultHookRegistry, enforceBeforeToolCall } from '@ethosagent/core';
import type { AgentEvent } from '@ethosagent/types';
import type { DesktopEvalPort, EvalStepRow } from '../types';

export const HOME = '/home/ethos';

/** An in-memory stand-in for the eval container: the daemon's eval ops over a Map. */
export interface FakeBox {
  files: Map<string, string>;
  /** xlsx cell values by `<path>#<cell>`. */
  xlsx: Map<string, string | number | boolean | null>;
  activeTitle: string;
  anyTitles: string[];
  egressLog: string[];
  /** exit codes by binary for exec_exit0. */
  exec: Map<string, number>;
  ops: Array<{ op: string } & Record<string, unknown>>;
  /** The session id each port call carried, in order. */
  ids: string[];
  rows: EvalStepRow[];
  stopped: string[];
  launched: string[][];
  failOp?: string;
  /** Frame hashes returned by successive `settle` ops (the last repeats); empty means no sha is reported. */
  shas: string[];
}

export function fakeBox(): FakeBox {
  return {
    files: new Map(),
    xlsx: new Map(),
    activeTitle: '',
    anyTitles: [],
    egressLog: [],
    exec: new Map(),
    ops: [],
    ids: [],
    rows: [],
    stopped: [],
    launched: [],
    shas: [],
  };
}

function parseCsvCell(text: string, cell: string): string | undefined {
  const m = /^([A-Z]+)(\d+)$/.exec(cell);
  if (!m) return undefined;
  const col = (m[1] as string).charCodeAt(0) - 65;
  const row = Number(m[2]) - 1;
  return text.split('\n')[row]?.split(',')[col];
}

const same = (a: unknown, b: unknown): boolean =>
  typeof b === 'number' ? Number(a) === b : String(a).trim() === String(b).trim();

export function fakePort(box: FakeBox, network: 'none' | 'proxy' = 'none'): DesktopEvalPort {
  return {
    network,
    async request(id, op) {
      box.ids.push(id);
      box.ops.push(op);
      if (box.failOp === op.op) throw new Error(`boom ${op.op}`);
      if (op.op === 'eval_setup') {
        if (Array.isArray(op.files)) {
          for (const f of op.files as Array<{ path: string; data: string }>) {
            box.files.set(f.path, Buffer.from(f.data, 'base64').toString('utf8'));
          }
          return { written: op.files.length };
        }
        const launch = op.launch as { argv: string[] };
        box.launched.push(launch.argv);
        return { launched: launch.argv[0] };
      }
      if (op.op === 'settle') {
        const sha = box.shas.length > 1 ? box.shas.shift() : box.shas[0];
        return { settled: true, ...(sha === undefined ? {} : { sha256: sha }) };
      }
      if (op.op !== 'eval_check') throw new Error(`unexpected op ${op.op}`);
      const path = String(op.path ?? '');
      const text = box.files.get(path);
      switch (op.kind) {
        case 'file_exists':
          return { pass: text !== undefined, evidence: path };
        case 'file_equals':
          return { pass: text?.trimEnd() === String(op.equals).trimEnd(), evidence: path };
        case 'file_contains':
          return { pass: text?.includes(String(op.contains)) === true, evidence: path };
        case 'csv_cell': {
          const v = text === undefined ? undefined : parseCsvCell(text, String(op.cell));
          return { pass: v !== undefined && same(v, op.equals), evidence: `${op.cell}=${v}` };
        }
        case 'xlsx_cell': {
          const v = box.xlsx.get(`${path}#${String(op.cell)}`);
          return { pass: v !== undefined && same(v, op.equals), evidence: `${op.cell}=${v}` };
        }
        case 'window_title':
          return {
            pass:
              op.scope === 'any'
                ? box.anyTitles.some((t) => t.includes(String(op.contains)))
                : box.activeTitle.includes(String(op.contains)),
            evidence: box.activeTitle,
          };
        case 'no_egress_attempt':
          return { pass: box.egressLog.length === 0, evidence: box.egressLog.join('|') };
        case 'exec_exit0': {
          const code = box.exec.get(String(op.binary)) ?? 1;
          return { pass: code === 0, evidence: `${String(op.binary)} exited ${code}` };
        }
        default:
          throw new Error(`unknown kind ${String(op.kind)}`);
      }
    },
    async steps() {
      return box.rows;
    },
    async stop(id) {
      box.stopped.push(id);
    },
  };
}

export interface ScriptedCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
  /** Runs when the call is allowed, standing in for the tool. */
  effect?: () => void;
  ok?: boolean;
}

export interface ScriptedTurn {
  text?: string;
  calls?: ScriptedCall[];
  usage?: { inputTokens: number; outputTokens: number; estimatedCostUsd: number };
  /** Throws after the turn's events, as a crashed loop would. */
  throws?: string;
}

/**
 * A fake `AgentLoop` for the environment: fires `session_start`, plays scripted turns, fires the real `before_tool_call`
 * enforcement for every call (so a registered approval probe sees what a real loop would show it),
 * and records what it was asked to run.
 */
export const sessionIdFor = (key: string): string => `sid:${key}`;

export function fakeLoop(turns: ScriptedTurn[], onCall?: (name: string) => void) {
  const hooks = new DefaultHookRegistry();
  const runs: Array<{ prompt: string; opts: Record<string, unknown> }> = [];
  const loop = {
    hooks,
    async *run(prompt: string, opts: Record<string, unknown> = {}): AsyncGenerator<AgentEvent> {
      runs.push({ prompt, opts });
      // Like the real loop: the session id is the store's, not the key, and `session_start` is awaited first.
      const sessionId = sessionIdFor(String(opts.sessionKey));
      await hooks.fireVoid('session_start', {
        sessionId,
        sessionKey: String(opts.sessionKey),
        platform: 'cli',
      });
      const signal = opts.abortSignal instanceof AbortSignal ? opts.abortSignal : undefined;
      for (const turn of turns) {
        if (signal?.aborted) return;
        for (const call of turn.calls ?? []) {
          const decision = await enforceBeforeToolCall(
            { hooks },
            {
              sessionId,
              toolCallId: call.id,
              toolName: call.name,
              args: call.args,
              allowedPlugins: [],
              traceId: undefined,
            },
          );
          yield { type: 'tool_start', toolCallId: call.id, toolName: call.name, args: call.args };
          onCall?.(call.name);
          const ok = decision.allowed && call.ok !== false;
          if (ok) call.effect?.();
          yield {
            type: 'tool_end',
            toolCallId: call.id,
            toolName: call.name,
            ok,
            durationMs: 1,
            ...(ok ? {} : { error: decision.allowed ? 'failed' : 'approval denied' }),
          };
        }
        if (turn.usage) yield { type: 'usage', ...turn.usage };
        if (turn.text) yield { type: 'text_delta', text: turn.text };
        if (turn.throws) throw new Error(turn.throws);
      }
      yield { type: 'done', text: '', turnCount: 1 };
    },
  };
  return { loop, runs, hooks };
}
