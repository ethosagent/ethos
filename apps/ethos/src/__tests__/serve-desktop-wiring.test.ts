// The composition-root half of the desktop live view (plan 08 Task 6.2, D18).
//
// `createWebApi` takes `desktopSessions` (the loop's desktop manager registry, borrowed through
// `CreateAgentLoopResult.desktopViews`) and returns a `desktopSocket` that has to be attached to the
// listening server. Without the registry the lane refuses every connection with
// `session_unavailable`; without the attach the path never upgrades at all. Both are host-side
// wiring, correct only where the desktop tools run IN THIS PROCESS.
//
// Asserted against SOURCE for the reason serve-takeover-wiring.test.ts records: `commands/serve.ts`
// imports `@ethosagent/acp-server`, so the module is not importable from a repo-rooted vitest run.

import { describe, expect, it } from 'vitest';
import { bootFileWith, readBootSources } from '../commands/__tests__/boot-sources';
import { readGatewaySources } from '../commands/__tests__/gateway-sources';
import { readServeSources } from '../commands/__tests__/serve-sources';

describe('in-process hosts wire the desktop live-view lane', () => {
  it('serve.ts borrows the loop registry and hands it to the web API, never building a second manager', () => {
    const src = readServeSources();
    expect(src).toContain('desktopViews = result.desktopViews;');
    expect(src).toContain('...(desktopViews ? { desktopSessions: desktopViews } : {}),');
    expect(src).not.toContain('createDesktopSessionManager');
  });

  it('serve.ts attaches and closes the desktop lane beside the others', () => {
    const src = readServeSources();
    expect(src).toContain('created.desktopSocket.attach(server);');
    expect(src).toContain('created.desktopSocket.close(),');
  });

  it('boot.ts attaches and closes it through the shared buildServeWebApi', () => {
    const src = bootFileWith(
      'buildServeWebApi({',
      'created.desktopSocket.attach(target);',
      'created.desktopSocket.close(),',
    );
    expect(src).toContain('...(shared.desktopViews ? { desktopViews: shared.desktopViews } : {}),');
    expect(src).toContain('created.desktopSocket.attach(target);');
    expect(src).toContain('created.desktopSocket.close(),');
    expect(readBootSources()).not.toContain('desktopSessions');
  });
});

describe('the gateway cannot reach an in-process desktop', () => {
  it('hosts no web API, so no desktop lane is wired there', () => {
    const src = readGatewaySources();
    expect(src).not.toContain('desktopSocket');
    expect(src).not.toContain('desktopSessions');
  });
});
