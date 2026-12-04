// The real `DaytonaClientLike` over the v0 client of `@daytona/sdk@2.0.0`
// (`new Daytona({ apiKey }).v0`). The SDK is imported on first use, so a process that never
// routes to Daytona never loads it.
//
// Every call goes through a client built with the vault key passed explicitly: the v0 client uses
// `config.apiKey` over the ambient `DAYTONA_API_KEY` (dist/esm/v0/Daytona.js:168-195 and the
// `Bearer ${this.apiKey || this.jwtToken}` header), and the root client pins the endpoint to
// `V0_API_URL` (dist/esm/root-config.js `v0ApiUrl`). Limitations the SDK gives no option to clear:
// `DAYTONA_V0_API_URL` (dev only) still redirects the endpoint, `DAYTONA_TARGET` still sets the
// region of a create that names none, and `DAYTONA_JWT_TOKEN` / `DAYTONA_ORGANIZATION_ID` are read
// but never sent while an API key is set. Pinned by `__tests__/client.test.ts`.

import type { DaytonaV0Client } from '@daytona/sdk';
import type { Sandbox } from '@daytona/sdk/v0';
import type { DaytonaClientLike, DaytonaConnection, DaytonaRunOpts } from './client-like';
import { isGone } from './map';
import { ExecResultSchema, narrow } from './schemas';

type Sdk = typeof import('@daytona/sdk');

let sdk: Promise<Sdk> | undefined;
const loadSdk = (): Promise<Sdk> => {
  sdk ??= import('@daytona/sdk');
  return sdk;
};

/** Seconds a create, start, stop or pause waits for its state (the SDK's own default is 60). */
const LIFECYCLE_TIMEOUT_S = 120;
/** Boxes read by one `list` (`ListSandboxesQuery.limit` is a page size, not a cap). */
const MAX_LISTED = 10_000;

/** Reject with the signal's reason when it aborts; the command itself is not cancelled. */
function raceAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new Error('aborted'));
    if (signal.aborted) return onAbort();
    signal.addEventListener('abort', onAbort, { once: true });
    work.then(
      (v) => {
        signal.removeEventListener('abort', onAbort);
        resolve(v);
      },
      (e: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(e);
      },
    );
  });
}

function infoOf(sbx: Sandbox): unknown {
  return {
    id: sbx.id,
    state: sbx.state,
    target: sbx.target,
    labels: sbx.labels,
    createdAt: sbx.createdAt,
    sandboxClass: sbx.sandboxClass,
  };
}

export function createDaytonaClient(conn: DaytonaConnection): DaytonaClientLike {
  let root: Promise<DaytonaV0Client> | undefined;
  const daytona = (): Promise<DaytonaV0Client> => {
    root ??= loadSdk().then(({ Daytona }) => new Daytona({ apiKey: conn.apiKey }).v0);
    root.catch(() => {
      root = undefined;
    });
    return root;
  };
  // One SDK handle per box, from create or get; commands and files need a handle. Bounded by the
  // live boxes: an entry is dropped on stop, pause and delete (a handle's state is stale after
  // them; the next call re-reads), and when a call says the box is gone. Pinned by
  // `__tests__/client.test.ts` ("forgets a box").
  const boxes = new Map<string, Promise<Sandbox>>();
  const fresh = async (id: string): Promise<Sandbox> => {
    const have = (await daytona()).get(id);
    boxes.set(id, have);
    have.catch(() => boxes.delete(id));
    return have;
  };
  const handle = (id: string): Promise<Sandbox> => boxes.get(id) ?? fresh(id);
  /** Run `f` on the box's handle; a box-gone failure (not a missing file) forgets the box. */
  const onBox = async <T>(id: string, f: (sbx: Sandbox) => Promise<T>): Promise<T> => {
    try {
      return await f(await handle(id));
    } catch (err) {
      if (boxGone(err)) boxes.delete(id);
      throw err;
    }
  };

  return {
    async create(opts) {
      const d = await daytona();
      const sbx = await d.create({ ...opts }, { timeout: LIFECYCLE_TIMEOUT_S });
      boxes.set(sbx.id, Promise.resolve(sbx));
      return infoOf(sbx);
    },
    async get(id) {
      return infoOf(await fresh(id));
    },
    async start(id) {
      const sbx = await fresh(id);
      await sbx.start(LIFECYCLE_TIMEOUT_S);
      boxes.set(id, Promise.resolve(sbx));
    },
    async stop(id) {
      await onBox(id, (sbx) => sbx.stop(LIFECYCLE_TIMEOUT_S));
      boxes.delete(id);
    },
    async pause(id) {
      await onBox(id, (sbx) => sbx.pause(LIFECYCLE_TIMEOUT_S));
      boxes.delete(id);
    },
    async delete(id) {
      try {
        await onBox(id, (sbx) => sbx.delete(LIFECYCLE_TIMEOUT_S));
      } finally {
        boxes.delete(id);
      }
    },
    async run(id, cmd, o: DaytonaRunOpts) {
      const res = await onBox(id, async (sbx) => {
        const work = sbx.process.executeCommand(cmd, o.cwd, o.envs, o.timeoutSeconds);
        return o.signal ? raceAbort(work, o.signal) : work;
      });
      const r = narrow(ExecResultSchema, res, 'command result');
      // `executeCommand` reports one `result` (the output) and no separate stderr.
      if (r.result) o.onStdout(r.result);
      return { exitCode: r.exitCode };
    },
    async readFile(id, path) {
      const buf = await onBox(id, (sbx) => sbx.fs.downloadFile(path));
      return new Uint8Array(buf);
    },
    async writeFile(id, path, data) {
      await onBox(id, (sbx) => sbx.fs.uploadFile(Buffer.from(data), path));
    },
    async setAutoInterval(id, kind, minutes) {
      await onBox(id, (sbx) =>
        kind === 'stop' ? sbx.setAutostopInterval(minutes) : sbx.setAutoPauseInterval(minutes),
      );
    },
    async updateNetworkSettings(id, settings) {
      await onBox(id, (sbx) => sbx.updateNetworkSettings({ ...settings }));
    },
    async refreshActivity(id) {
      await onBox(id, (sbx) => sbx.refreshActivity());
    },
    async list(labels) {
      const d = await daytona();
      const out: unknown[] = [];
      for await (const sbx of d.list({ labels, limit: 100 })) {
        out.push(infoOf(sbx));
        if (out.length >= MAX_LISTED) break;
      }
      return out;
    },
    async createSnapshot(id, name) {
      await onBox(id, (sbx) => sbx.createSnapshot(name, LIFECYCLE_TIMEOUT_S));
    },
  };
}

/** The box itself is gone (not a missing file inside it). */
function boxGone(err: unknown): boolean {
  return isGone(err) && !(err instanceof Error && err.name === 'DaytonaFileNotFoundError');
}
