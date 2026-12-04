// The real `ModalClientLike` over the pinned `modal@0.11.1` SDK. The SDK is imported on first
// use, so a process that never routes to Modal never loads it.
//
// Every client is built with the vault's token pair and `environment` passed explicitly
// (`ModalClientParams`, d.ts:10745): an explicit token replaces `MODAL_TOKEN_ID/SECRET` and the
// `~/.modal.toml` profile, and clears any OAuth credentials (dist/index.js:79159-79169). Pinned
// by `__tests__/client.test.ts`. Limitations: `MODAL_SERVER_URL`, `MODAL_PROFILE` and
// `MODAL_SANDBOX_V2` in the host env still apply (the constructor reads them and has no param
// that overrides them, dist/index.js:79149, 74118, 74157).

import type { App, Image, ModalClient, Sandbox } from 'modal';
import type {
  ModalClientLike,
  ModalConnection,
  ModalCreateOpts,
  ModalRunOpts,
} from './client-like';
import { isGone } from './map';

type Sdk = typeof import('modal');

let sdk: Promise<Sdk> | undefined;
const loadSdk = (): Promise<Sdk> => {
  sdk ??= import('modal');
  return sdk;
};

/** Layers the default image carries on top of Debian (seeding needs git; probes need curl). */
const TOOLS_LAYER = [
  'RUN apt-get update && apt-get install -y --no-install-recommends git curl ca-certificates && rm -rf /var/lib/apt/lists/*',
];

/** Upper bound on boxes read by one `list` call. */
const MAX_LISTED = 1000;

/** `getTags` calls one `list` keeps in flight. */
const TAG_READS_IN_FLIGHT = 8;

export function createModalClient(conn: ModalConnection): ModalClientLike {
  let client: Promise<ModalClient> | undefined;
  const modal = (): Promise<ModalClient> => {
    client ??= loadSdk().then(
      ({ ModalClient: Ctor }) =>
        new Ctor({
          tokenId: conn.tokenId,
          tokenSecret: conn.tokenSecret,
          ...(conn.environment !== undefined ? { environment: conn.environment } : {}),
        }),
    );
    return client;
  };
  let appP: Promise<App> | undefined;
  const app = async (): Promise<App> => {
    appP ??= modal().then((m) => m.apps.fromName(conn.appName, { createIfMissing: true }));
    appP.catch(() => {
      appP = undefined;
    });
    return appP;
  };
  // `sandboxes.fromId` does no lookup (dist/index.js:77255): a handle is free, a missing box
  // fails on its first RPC.
  const box = async (id: string): Promise<Sandbox> => (await modal()).sandboxes.fromId(id);
  const images = new Map<string, Image>();
  const imageFor = async (src: ModalCreateOpts['image']): Promise<Image> => {
    const m = await modal();
    if ('imageId' in src) return m.images.fromId(src.imageId);
    const key = `${src.registry}|${src.withTools}`;
    let img = images.get(key);
    if (!img) {
      const base = m.images.fromRegistry(src.registry);
      img = src.withTools ? base.dockerfileCommands(TOOLS_LAYER) : base;
      images.set(key, img);
    }
    return img;
  };

  async function run(id: string, argv: string[], o: ModalRunOpts): Promise<{ exitCode: number }> {
    if (o.signal?.aborted) throw new Error('aborted');
    const sb = await box(id);
    const proc = await sb.exec(argv, {
      mode: 'text',
      env: o.env,
      ...(o.workdir !== undefined ? { workdir: o.workdir } : {}),
      ...(o.timeoutMs !== undefined ? { timeoutMs: o.timeoutMs } : {}),
    });
    // Always send EOF, so a command that reads stdin never waits on an open pipe.
    const writer = proc.stdin.getWriter();
    try {
      if (o.stdin !== undefined) await writer.write(o.stdin);
      await writer.close();
    } finally {
      writer.releaseLock();
    }
    const readers = [proc.stdout.getReader(), proc.stderr.getReader()];
    const sinks = [o.onStdout, o.onStderr];
    const onAbort = () => {
      // The SDK has no process kill (d.ts:10630): stop reading; the remote command runs on.
      for (const r of readers) r.cancel().catch(() => undefined);
    };
    o.signal?.addEventListener('abort', onAbort, { once: true });
    try {
      await Promise.all(
        readers.map(async (reader, i) => {
          for (;;) {
            const { value, done } = await reader.read();
            if (value) sinks[i]?.(value);
            if (done) return;
          }
        }),
      );
      if (o.signal?.aborted) throw new Error('aborted');
      return { exitCode: await proc.wait() };
    } finally {
      o.signal?.removeEventListener('abort', onAbort);
      for (const r of readers) r.releaseLock();
    }
  }

  return {
    async create(opts) {
      // The image lookup, the client and the app resolve in parallel. The image lookup is the one
      // place a gone image surfaces (caught here by sentinel); any other create failure (app,
      // quota, network) keeps its own error.
      const srcId = 'imageId' in opts.image ? opts.image.imageId : undefined;
      const [image, m, a] = await Promise.all([
        imageFor(opts.image).catch((err: unknown) => {
          if (srcId !== undefined && isGone(err)) return { imageGone: srcId };
          throw err;
        }),
        modal(),
        app(),
      ]);
      if ('imageGone' in image) return image;
      const { image: _image, ...params } = opts;
      const sb = await m.sandboxes.create(a, image, params);
      return { sandboxId: sb.sandboxId };
    },
    run,
    async readFile(id, path) {
      return (await box(id)).filesystem.readBytes(path);
    },
    async writeFile(id, path, data) {
      await (await box(id)).filesystem.writeBytes(data, path);
    },
    async snapshotFilesystem(id, opts) {
      const image = await (await box(id)).snapshotFilesystem({ ttlMs: opts.ttlMs });
      return { imageId: image.imageId };
    },
    async terminate(id) {
      await (await box(id)).terminate();
    },
    async poll(id) {
      return (await box(id)).poll();
    },
    async list(tags) {
      const [m, a] = await Promise.all([modal(), app()]);
      const boxes: Sandbox[] = [];
      for await (const sb of m.sandboxes.list({ appId: a.appId, tags })) {
        boxes.push(sb);
        if (boxes.length >= MAX_LISTED) break;
      }
      // One `getTags` RPC per box, at most `TAG_READS_IN_FLIGHT` at a time, in list order.
      const out: unknown[] = new Array(boxes.length);
      let next = 0;
      const worker = async () => {
        for (let i = next++; i < boxes.length; i = next++) {
          const sb = boxes[i];
          if (sb) out[i] = { sandboxId: sb.sandboxId, tags: await sb.getTags() };
        }
      };
      await Promise.all(
        Array.from({ length: Math.min(TAG_READS_IN_FLIGHT, boxes.length) }, worker),
      );
      return out;
    },
    async imageExists(imageId) {
      await (await modal()).images.fromId(imageId);
    },
    async deleteImage(imageId) {
      await (await modal()).images.delete(imageId);
    },
  };
}
