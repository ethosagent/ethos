/**
 * The session picker never offers runner-written sessions: it asks the store to exclude `goal:`
 * attempts and `mission:` report turns (isMissionSessionKey, packages/core/src/chat-audience.ts).
 * Authored as .test.ts with createElement: the root vitest glob never runs .test.tsx.
 */

import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { render } from 'ink';
import { createElement } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { act, enableReactActEnvironment } from './helpers/ink-act';

const listSessions = vi.fn(async (_filter: unknown) => []);

// Only the two wiring names the modal uses; the prefix is the real core constant's value
// (pinned by packages/core/src/__tests__/chat-audience.test.ts).
vi.mock('@ethosagent/wiring', () => ({
  createSessionStore: () => ({ listSessions }),
  MISSION_SESSION_KEY_PREFIX: 'mission:',
}));

class FakeStdout extends EventEmitter {
  columns = 100;
  rows = 40;
  write(): boolean {
    return true;
  }
}

enableReactActEnvironment();

describe('SessionPickerModal', () => {
  it('excludes goal: and mission: sessions from the listing', async () => {
    const { SessionPickerModal } = await import('../components/SessionPickerModal');
    const stdin = new PassThrough() as PassThrough & Record<string, unknown>;
    stdin.isTTY = true;
    stdin.setRawMode = () => {};
    stdin.ref = () => {};
    stdin.unref = () => {};
    const app = render(
      createElement(SessionPickerModal, { onSelect: () => {}, onCancel: () => {} }),
      {
        stdout: new FakeStdout() as unknown as NodeJS.WriteStream,
        stdin: stdin as unknown as NodeJS.ReadStream,
        debug: true,
        exitOnCtrlC: false,
        patchConsole: false,
      },
    );
    await act(async () => {
      await new Promise((r) => setTimeout(r, 50));
    });
    app.unmount();
    expect(listSessions).toHaveBeenCalledWith({
      limit: 50,
      excludeKeyPrefixes: ['goal:', 'mission:'],
    });
  });
});
