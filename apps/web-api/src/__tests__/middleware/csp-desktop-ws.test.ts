import { describe, expect, it } from 'vitest';
import { SPA_SHELL_CSP } from '../../middleware/csp';

// plan 08 Task 6.2, last bullet. The desktop view opens a same-origin WebSocket (`ws:` / `wss:`)
// from the SPA, so the SPA shell policy must not restrict `connect-src` (nor fall back to a
// `default-src` that would). It sets framing only, because the SPA cannot sit under a script or
// style policy (see the comment at the top of middleware/csp.ts). Pinned here so a future tightening
// of the shell policy has to decide about the noVNC socket on purpose.

describe('SPA shell CSP and the desktop live-view socket', () => {
  it('sets only frame-ancestors, so a same-origin ws:/wss: connection is not restricted', () => {
    const directives = SPA_SHELL_CSP.split(';').map((d) => d.trim().split(/\s+/)[0]);
    expect(directives).toEqual(['frame-ancestors']);
    expect(SPA_SHELL_CSP).not.toMatch(/connect-src|default-src/);
  });
});
