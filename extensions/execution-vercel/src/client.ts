// The real `VercelClientLike` over the pinned `@vercel/sandbox@4.0.0` SDK. The SDK is imported
// on first use, so a process that never routes to Vercel never loads it.
//
// Every call passes `token`, `teamId` and `projectId` explicitly. The SDK takes credentials
// "all three or none" and falls back to ambient OIDC (`VERCEL_OIDC_TOKEN`) only when NONE are
// given (dist/utils/get-credentials.js `getCredentials`), so passing all three means no ambient
// env decides where the token goes. Pinned by `__tests__/client.test.ts`.

import type { Sandbox } from '@vercel/sandbox';
import type { VercelClientLike, VercelConnection, VercelRunOpts } from './client-like';
import { isGone } from './map';

type Sdk = typeof import('@vercel/sandbox');

let sdk: Promise<Sdk> | undefined;
const loadSdk = (): Promise<Sdk> => {
  sdk ??= import('@vercel/sandbox');
  return sdk;
};

/** Upper bound on sandboxes read by one `list` call (Modal's is the same). */
export const VERCEL_MAX_LISTED = 1000;

export function createVercelClient(conn: VercelConnection): VercelClientLike {
  const creds = { token: conn.token, teamId: conn.teamId, projectId: conn.projectId };
  // One SDK instance per sandbox, from create or get; commands and files need an instance.
  // Bounded by the live sandboxes: an entry is dropped on stop (the instance's session is over;
  // the next call gets a fresh one), on delete, and when a call says the sandbox is gone.
  // Pinned by `__tests__/client.test.ts` ("forgets a sandbox").
  const boxes = new Map<string, Promise<Sandbox>>();
  const forget = (name: string) => boxes.delete(name);
  const instance = (name: string): Promise<Sandbox> => {
    let have = boxes.get(name);
    if (!have) {
      // `resume` defaults to false: a stopped sandbox is NOT woken by this read.
      have = loadSdk().then(({ Sandbox: S }) => S.get({ name, ...creds }));
      boxes.set(name, have);
      have.catch(() => forget(name));
    }
    return have;
  };
  /** Run `f` on the sandbox's instance; a sandbox-gone failure forgets it. */
  const onBox = async <T>(name: string, f: (sbx: Sandbox) => Promise<T>): Promise<T> => {
    try {
      return await f(await instance(name));
    } catch (err) {
      if (isGone(err)) forget(name);
      throw err;
    }
  };

  async function run(name: string, cmd: string, o: VercelRunOpts): Promise<{ exitCode: number }> {
    return onBox(name, async (sbx) => {
      const command = await sbx.runCommand({
        cmd: 'bash',
        args: ['-lc', cmd],
        env: o.env,
        detached: true,
        stdin: o.stdin !== undefined,
        ...(o.cwd !== undefined ? { cwd: o.cwd } : {}),
        ...(o.sudo ? { sudo: true } : {}),
        ...(o.timeoutMs !== undefined ? { timeoutMs: o.timeoutMs } : {}),
        ...(o.signal ? { signal: o.signal } : {}),
      });
      if (o.stdin !== undefined) {
        await command.writeStdin(o.stdin);
        await command.closeStdin();
      }
      for await (const line of command.logs(o.signal ? { signal: o.signal } : {})) {
        if (line.stream === 'stdout') o.onStdout(line.data);
        else o.onStderr(line.data);
      }
      // A non-zero exit is the result, not a throw (dist/command.d.ts:184, :301).
      return { exitCode: (await command.wait(o.signal ? { signal: o.signal } : {})).exitCode };
    });
  }

  return {
    async create(o) {
      const { Sandbox: S } = await loadSdk();
      const base = {
        ...creds,
        persistent: true,
        timeout: o.timeoutMs,
        resources: { vcpus: o.vcpus },
        networkPolicy: o.networkPolicy,
        tags: o.tags,
        snapshotExpiration: o.snapshotExpirationMs,
        ...(o.region !== undefined ? { region: o.region } : {}),
      };
      const sbx = await S.create(
        o.snapshotId !== undefined
          ? { ...base, source: { type: 'snapshot', snapshotId: o.snapshotId } }
          : { ...base, ...(o.image !== undefined ? { image: o.image } : {}) },
      );
      boxes.set(sbx.name, Promise.resolve(sbx));
      return { name: sbx.name };
    },
    async resume(name) {
      const { Sandbox: S } = await loadSdk();
      forget(name);
      const sbx = await S.get({ name, resume: true, ...creds });
      boxes.set(name, Promise.resolve(sbx));
    },
    run,
    async readFile(name, path) {
      return onBox(name, async (sbx) => {
        const buf = await sbx.readFileToBuffer({ path });
        return buf === null ? null : new Uint8Array(buf);
      });
    },
    async writeFile(name, path, data) {
      await onBox(name, (sbx) => sbx.writeFiles([{ path, content: data }]));
    },
    async stop(name) {
      // `stop()` updates the instance with the sandbox the API returns, so `currentSnapshotId` is
      // the snapshot just taken (dist/sandbox.js `stop`).
      const out = await onBox(name, async (sbx) => {
        const stopped = await sbx.stop();
        return { snapshotId: stopped.snapshot?.id ?? sbx.currentSnapshotId };
      });
      forget(name);
      return out;
    },
    async delete(name) {
      try {
        await onBox(name, (sbx) => sbx.delete());
      } catch (err) {
        if (isGone(err)) return false;
        throw err;
      } finally {
        forget(name);
      }
      return true;
    },
    async getInfo(name) {
      const { Sandbox: S } = await loadSdk();
      const sbx = await S.get({ name, ...creds });
      return {
        name: sbx.name,
        status: sbx.status,
        tags: sbx.tags,
        createdAt: sbx.createdAt.getTime(),
        expiresAt: sbx.expiresAt?.getTime(),
        currentSnapshotId: sbx.currentSnapshotId,
      };
    },
    async list(tag) {
      const { Sandbox: S } = await loadSdk();
      // The SDK types the filter as exactly one literal key (`SingleTagFilter`, dist/api-client/
      // api-client.d.ts:1911), which a runtime key cannot satisfy; `Sandbox.list` itself takes it
      // as a plain record. This is a request value, not an SDK response.
      const tags = tag ? { [tag.key]: tag.value } : undefined;
      const pages = await S.list({ ...creds, ...(tags ? { tags: tags as { tag: string } } : {}) });
      // Auto-paginated, capped like the other adapters' lists (the provider logs a full page).
      const out: unknown[] = [];
      for await (const sbx of pages) {
        out.push(sbx);
        if (out.length >= VERCEL_MAX_LISTED) break;
      }
      return out;
    },
    async extendTimeout(name, ms) {
      await onBox(name, (sbx) => sbx.extendTimeout(ms));
    },
    async setNetworkPolicy(name, policy) {
      await onBox(name, (sbx) => sbx.update({ networkPolicy: policy }));
    },
    async snapshot(name, o) {
      const snap = await onBox(name, (sbx) => sbx.snapshot({ expiration: o.expirationMs }));
      // The SDK stopped the sandbox taking it; the next call gets a fresh instance.
      forget(name);
      return { snapshotId: snap.snapshotId, expiresAt: snap.expiresAt?.getTime() };
    },
  };
}
