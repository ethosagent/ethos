import { Hono } from 'hono';
import type { DesktopService } from '../services/desktop.service';

// `GET /desktop/frames/:sessionId/:runSeq/:step.png` — one recorded desktop frame (plan 08 Task 6.3).
//
// Mounted as a `RouteModule` with `auth: 'cookie'` (lib/builtin-route-modules.ts), the posture of
// `/documents`: an `<img src>` carries `ethos_auth` and cannot carry a Bearer header, and the
// `desktop.*` RPCs that list these frames are cookie-only too. The bytes come through the recorder
// (Storage `readBytes`, via the registry), never through `node:fs`; the path is derived from the
// session key's hash and two integers, so no request text reaches a filesystem path.
//
// Every miss is the same 404: an unknown session, one the caller cannot see in chat, a frame that
// was never recorded or has been pruned. Nothing here tells those apart.

const FILE = /^(\d{1,9})\.png$/;
const COUNT = /^\d{1,9}$/;

export interface DesktopFramesRoutesOptions {
  desktop: DesktopService;
}

export function desktopFramesRoutes(opts: DesktopFramesRoutesOptions): Hono {
  const app = new Hono();

  app.get('/:sessionId/:runSeq/:file', async (c) => {
    const runSeq = c.req.param('runSeq');
    const file = FILE.exec(c.req.param('file'));
    if (!COUNT.test(runSeq) || !file?.[1]) return c.notFound();
    const bytes = await opts.desktop.frame(
      c.req.param('sessionId'),
      Number(runSeq),
      Number(file[1]),
    );
    if (!bytes) return c.notFound();
    return new Response(Buffer.from(bytes), {
      headers: {
        'content-type': 'image/png',
        'content-length': String(bytes.byteLength),
        'cache-control': 'private, max-age=3600',
        'x-content-type-options': 'nosniff',
      },
    });
  });

  return app;
}
