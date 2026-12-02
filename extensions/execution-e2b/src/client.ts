// The real `E2BClientLike` over the pinned `e2b@2.64.0` SDK. The SDK is
// imported on first use, so a process that never routes to E2B never loads it.
//
// Every call passes the vault key and the endpoint explicitly (`apiKey`,
// `domain`, `apiUrl`, `debug: false`): the SDK falls back to E2B_API_KEY,
// E2B_DOMAIN, E2B_API_URL and E2B_DEBUG from the host env only when an option
// is absent (`opts.apiKey || ConnectionConfig.apiKey`, dist/index.mjs:1140-1151),
// so none of those decides where this key goes. Pinned by
// `__tests__/client.test.ts`. Limitation: E2B_SANDBOX_URL (deprecated) still
// overrides the per-sandbox URL when set in the host env; no option clears it.

import type { CommandStartOpts, Sandbox } from 'e2b';
import type { E2BClientLike, E2BConnection, E2BRunOpts } from './client-like';
import { isGone } from './map';
import { ErrorShapeSchema } from './schemas';

type Sdk = typeof import('e2b');

let sdk: Promise<Sdk> | undefined;
const loadSdk = (): Promise<Sdk> => {
  sdk ??= import('e2b');
  return sdk;
};

/** Upper bound on `Sandbox.list` pages read in one call (100 per page). */
const MAX_LIST_PAGES = 100;

export function createE2BClient(conn: E2BConnection): E2BClientLike {
  const base = {
    apiKey: conn.apiKey,
    domain: conn.domain,
    apiUrl: `https://api.${conn.domain}`,
    debug: false,
  };
  // One SDK instance per box, from create or connect; commands and files need an instance.
  // Bounded by the live boxes: an entry is dropped on pause (the instance's connection does not
  // survive it; the next call reconnects, which resumes), on kill, and when a call says the box
  // is gone. Pinned by `__tests__/client.test.ts` ("forgets a box").
  const boxes = new Map<string, Promise<Sandbox>>();
  /** Run `f` on the box's instance; a box-gone failure (not a missing file) forgets the box. */
  const onBox = async <T>(id: string, f: (sbx: Sandbox) => Promise<T>): Promise<T> => {
    try {
      return await f(await instance(id));
    } catch (err) {
      if (boxGone(err)) boxes.delete(id);
      throw err;
    }
  };
  const instance = (id: string): Promise<Sandbox> => {
    let have = boxes.get(id);
    if (!have) {
      have = loadSdk().then(({ Sandbox }) => Sandbox.connect(id, base));
      boxes.set(id, have);
      have.catch(() => boxes.delete(id));
    }
    return have;
  };

  async function run(id: string, cmd: string, o: E2BRunOpts): Promise<{ exitCode: number }> {
    const { CommandExitError } = await loadSdk();
    const opts: CommandStartOpts = {
      envs: o.envs,
      onStdout: o.onStdout,
      onStderr: o.onStderr,
      // Output streams through the callbacks; the SDK keeps no second copy.
      retainOutput: false,
      ...(o.cwd !== undefined ? { cwd: o.cwd } : {}),
      ...(o.timeoutMs !== undefined ? { timeoutMs: o.timeoutMs } : {}),
      ...(o.signal ? { signal: o.signal } : {}),
    };
    const stdin = o.stdin;
    try {
      return await onBox(id, async (sbx) => {
        if (stdin === undefined) {
          return {
            exitCode: (await sbx.commands.run(cmd, { ...opts, background: false })).exitCode,
          };
        }
        const handle = await sbx.commands.run(cmd, { ...opts, background: true, stdin: true });
        await handle.sendStdin(stdin);
        await handle.closeStdin();
        return { exitCode: (await handle.wait()).exitCode };
      });
    } catch (err) {
      // `run`/`wait` throw on a non-zero exit (d.ts:6662); that is a result here.
      if (err instanceof CommandExitError) return { exitCode: err.exitCode };
      throw err;
    }
  }

  return {
    async create(opts) {
      const { Sandbox } = await loadSdk();
      const sbx = await Sandbox.create({ ...opts, ...base });
      boxes.set(sbx.sandboxId, Promise.resolve(sbx));
      return { sandboxId: sbx.sandboxId };
    },
    async connect(id, opts) {
      const { Sandbox } = await loadSdk();
      const sbx = await Sandbox.connect(id, { ...opts, ...base });
      boxes.set(id, Promise.resolve(sbx));
      return { sandboxId: sbx.sandboxId };
    },
    run,
    readFile(id, path) {
      return onBox(id, (sbx) => sbx.files.read(path, { format: 'bytes' }));
    },
    async writeFile(id, path, data) {
      await onBox(id, (sbx) => sbx.files.write(path, data));
    },
    async pause(id, opts) {
      const { Sandbox } = await loadSdk();
      boxes.delete(id);
      return Sandbox.pause(id, { ...opts, ...base });
    },
    async setTimeout(id, timeoutMs) {
      const { Sandbox } = await loadSdk();
      await Sandbox.setTimeout(id, timeoutMs, base);
    },
    async kill(id) {
      const { Sandbox } = await loadSdk();
      boxes.delete(id);
      return Sandbox.kill(id, base);
    },
    async getInfo(id) {
      const { Sandbox } = await loadSdk();
      try {
        return await Sandbox.getInfo(id, base);
      } catch (err) {
        if (boxGone(err)) boxes.delete(id);
        throw err;
      }
    },
    async list(query) {
      const { Sandbox } = await loadSdk();
      const pages = Sandbox.list({ ...base, query, limit: 100 });
      const out: unknown[] = [];
      for (let i = 0; i < MAX_LIST_PAGES && pages.hasNext; i++)
        out.push(...(await pages.nextItems()));
      return out;
    },
    async createSnapshot(id, opts) {
      const { Sandbox } = await loadSdk();
      return Sandbox.createSnapshot(id, { ...opts, ...base });
    },
    async deleteSnapshot(snapshotId) {
      const { Sandbox } = await loadSdk();
      return Sandbox.deleteSnapshot(snapshotId, base);
    },
    async updateNetwork(id, network) {
      const { Sandbox } = await loadSdk();
      await Sandbox.updateNetwork(id, network, base);
    },
  };
}

/** The box itself is gone (not a missing file inside it). */
function boxGone(err: unknown): boolean {
  if (!isGone(err)) return false;
  const shape = ErrorShapeSchema.safeParse(err);
  return !(shape.success && shape.data.name === 'FileNotFoundError');
}
