import { type Args, type Ctx, createCtx, isRecord } from './ops/context';
import { evalCheckOp, evalSetupOp } from './ops/eval';
import { fileGetOp, filePutOp } from './ops/files';
import { keyOp, typeOp } from './ops/keyboard';
import { activeWindowOp, createOcrOp } from './ops/ocr';
import { dragOp, pointerOp, scrollOp } from './ops/pointer';
import { screenshotOp, settleOp } from './ops/screenshot';
import { type DaemonDeps, type Desktopd, OpError, PROTOCOL_VERSION, type Reply } from './types';

type Op = (ctx: Ctx, args: Args) => Promise<Record<string, unknown>>;

function fail(id: number | string | null, code: OpError['code'], error: string): Reply {
  return { id, ok: false, code, error };
}

/**
 * Op dispatch for desktopd (wire format: extensions/tools-desktop/PROTOCOL.md).
 * Pure over `deps`, so unit tests inject a fake `run`; the real wiring is in
 * daemon/desktopd.ts.
 */
export function createDesktopd(deps: DaemonDeps): Desktopd {
  const ctx = createCtx(deps);
  const ops: Record<string, Op> = {
    hello: async () => {
      const screen = await ctx.screen();
      return { v: PROTOCOL_VERSION, daemon: 'desktopd', screen, eval: deps.evalEnabled };
    },
    screenshot: screenshotOp,
    ocr: createOcrOp(),
    active_window: activeWindowOp,
    pointer: pointerOp,
    drag: dragOp,
    scroll: scrollOp,
    type: typeOp,
    key: keyOp,
    settle: settleOp,
    file_put: filePutOp,
    file_get: fileGetOp,
    eval_setup: evalSetupOp,
    eval_check: evalCheckOp,
  };
  for (const [name, proxyOp] of Object.entries(deps.proxyOps ?? {})) {
    ops[name] = async (_ctx, args) => proxyOp(args);
  }
  return {
    async handle(request) {
      if (!isRecord(request)) return fail(null, 'input_invalid', 'request must be a JSON object');
      const id =
        typeof request.id === 'number' || typeof request.id === 'string' ? request.id : null;
      if (request.v !== PROTOCOL_VERSION) {
        return fail(id, 'input_invalid', `unsupported protocol version ${String(request.v)}`);
      }
      const name = request.op;
      if (typeof name !== 'string') return fail(id, 'input_invalid', 'op must be a string');
      const op = Object.hasOwn(ops, name) ? ops[name] : undefined;
      if (!op) return fail(id, 'unknown_op', `unknown op ${name}`);
      try {
        return { id, ok: true, ...(await op(ctx, request)) };
      } catch (e) {
        if (e instanceof OpError) return fail(id, e.code, e.message);
        if (typeof e === 'object' && e !== null && (e as { killed?: unknown }).killed === true) {
          return fail(id, 'timeout', `${name} timed out`);
        }
        const code =
          typeof e === 'object' && e !== null ? (e as { code?: unknown }).code : undefined;
        if (code === 'ENOENT')
          return fail(id, 'not_found', e instanceof Error ? e.message : 'not found');
        return fail(id, 'exec_failed', e instanceof Error ? e.message : String(e));
      }
    },
  };
}
