import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Form } from 'antd';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  personalityProviderPatch,
  sandboxPinHelp,
} from '../../../components/personality/SandboxProviderSelect';
import { buildSandboxPatch, sandboxFormFromConfig, sandboxPinOptions } from '../lib/sandbox';
import { SandboxPinRowsView, sandboxPinIds } from '../panes/execution-sandbox-pins';
import { configGetFixture } from './config-get-fixture';

// A real user set `execution.sandbox.provider: fake` and ran a goal as `engineer`, which stayed
// on docker: the opt-in (`execution.sandbox.for.<id>`) lived only on the personality's Execution
// tab. Settings → Execution → Sandbox now lists every personality with that pin, saved by the page
// Save through the same key and encoding the Execution tab uses.

const PEOPLE = [
  { id: 'engineer', name: 'Engineer' },
  { id: 'chat', name: 'chat' },
];

function render(pins: Record<string, string>, provider = 'fake') {
  return renderToStaticMarkup(
    createElement(
      Form,
      { initialValues: { executionSandbox: { for: pins, provider } } },
      createElement(SandboxPinRowsView, {
        personalities: PEOPLE,
        pins,
        providers: [],
        defaultProvider: provider,
      }),
    ),
  );
}

describe('Settings → Execution → Sandbox per-personality pins', () => {
  it('renders a row per personality with the config key and a gateway-restart badge', () => {
    const html = render({});
    expect(html).toContain('Engineer (engineer)');
    expect(html).toContain('>chat<');
    expect(html).toContain('execution.sandbox.for.&lt;id&gt;');
    expect(html).toContain('gateway restart');
    expect(html).toContain('not pinned');
    expect(html).toContain('Choosing a Sandbox provider alone routes no one');
    expect(html).toContain('now fake');
  });

  it('shows the pinned provider, and a pin whose personality is gone', () => {
    const html = render({ engineer: 'fake', ghost: 'e2b' });
    expect(html).toContain('fake');
    expect(html).toContain('ghost');
    expect(html).toContain('No personality with this id is loaded');
    expect(sandboxPinIds(PEOPLE, { ghost: 'e2b', engineer: 'fake' })).toEqual([
      'engineer',
      'chat',
      'ghost',
    ]);
  });

  it('the page Save builds execution.sandbox.for.<id>, the same patch the Execution tab sends', () => {
    const form = sandboxFormFromConfig(configGetFixture().executionSandbox);
    const pinned = buildSandboxPatch({ ...form, for: { engineer: 'fake' } });
    expect(pinned.for).toEqual({ engineer: 'fake' });
    expect(pinned.for).toEqual(personalityProviderPatch('engineer', 'fake').executionSandbox?.for);
    const cleared = buildSandboxPatch({ ...form, for: { engineer: '' } });
    expect(cleared.for).toEqual(personalityProviderPatch('engineer', '').executionSandbox?.for);
    expect(cleared.for).toEqual({ engineer: null });
  });

  it('offers not pinned and the providers; no "deployment default" pin (for.<id> names a provider)', () => {
    const options = sandboxPinOptions([]);
    expect(options).toEqual([{ value: '', label: 'not pinned' }]);
    expect(JSON.stringify(options)).not.toContain('deployment default');
  });

  it('replaces the read-only list in the pane', () => {
    const pane = readFileSync(
      join(import.meta.dirname, '..', 'panes', 'execution-sandbox.tsx'),
      'utf8',
    );
    expect(pane).toContain('<SandboxPinRows />');
    expect(pane).not.toContain('Per-personality providers:');
  });
});

describe('the Execution tab help says a pin is what routes', () => {
  it('states that choosing a provider routes the tools, and the one other way in', () => {
    const help = sandboxPinHelp('engineer', 'fake');
    expect(help).toContain(
      "Choosing a provider here is what routes this personality's tools into that cloud sandbox",
    );
    expect(help).toContain('execution.sandbox.for.engineer');
    expect(help).toContain('execution: remote');
    expect(help).toContain('the deployment default (fake)');
    expect(help).not.toContain('Only used when this personality runs in a cloud sandbox');
  });

  it('shows the not-routed hint from the posture', () => {
    const tab = readFileSync(
      join(import.meta.dirname, '..', '..', '..', 'components', 'personality', 'ExecutionTab.tsx'),
      'utf8',
    );
    expect(tab).toContain('posture.sandboxNotRouted.message');
  });
});
