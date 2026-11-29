import type { SandboxListEntry } from '@ethosagent/web-contracts';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { providerNotes, SandboxTable } from '../SandboxTable';

const row = (over: Partial<SandboxListEntry> = {}): SandboxListEntry => ({
  key: 'goal:g1',
  provider: 'e2b',
  state: 'running',
  region: 'us-east',
  providerSandboxId: 'sb_1',
  activeMinutes: 1.5,
  wallMinutes: 3,
  costUsd: 0.0123,
  ...over,
});

const render = (props: Partial<Parameters<typeof SandboxTable>[0]> = {}) =>
  renderToStaticMarkup(
    createElement(SandboxTable, { workspaces: [row()], onOpen: () => {}, ...props }),
  );

describe('SandboxTable', () => {
  it('renders key, provider, state and cost per workspace', () => {
    const html = render({
      workspaces: [row(), row({ key: 'job:j1', state: 'lost', costUsd: null })],
    });
    expect(html).toContain('goal:g1');
    expect(html).toContain('job:j1');
    expect(html).toContain('e2b');
    expect(html).toContain('⏳ running');
    expect(html).toContain('✗ lost');
    expect(html).toContain('0.0123');
  });

  it('shows the hibernate capability badge from hibernateBadges', () => {
    expect(render({ hibernateBadges: { e2b: 'filesystem' } })).toContain('hibernate: filesystem');
    expect(render()).not.toContain('hibernate:');
  });

  it('shows each provider note after the badge', () => {
    const html = render({ providerNotes: { e2b: ['egress: not enforced', 'not live-verified'] } });
    expect(html).toContain('egress: not enforced');
    expect(html).toContain('not live-verified');
  });

  it('providerNotes flags unenforced egress and unverified adapters only', () => {
    expect(providerNotes({ capabilities: { egress: 'none' }, liveVerified: false })).toEqual([
      'egress: not enforced',
      'not live-verified',
    ]);
    expect(providerNotes({ capabilities: { egress: 'cidr+domain' }, liveVerified: true })).toEqual(
      [],
    );
  });

  it('shows the empty state', () => {
    expect(render({ workspaces: [] })).toContain('No sandbox workspaces.');
  });

  it('derives the Kind column from the key prefix', () => {
    const html = render({
      workspaces: [
        row({ key: 'goal:x' }),
        row({ key: 'session:x' }),
        row({ key: 'job:x' }),
        row({ key: 'eval:x' }),
        row({ key: 'other' }),
      ],
    });
    for (const kind of ['goals', 'chat', 'jobs', 'evals']) expect(html).toContain(`>${kind}<`);
    expect(html).toContain('>-<');
  });
});
