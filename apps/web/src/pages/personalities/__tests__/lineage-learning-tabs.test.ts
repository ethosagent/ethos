import type { EvolutionTreeNode } from '@ethosagent/web-contracts';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { App as AntApp } from 'antd';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { configKeys } from '../../../features/config/api/keys';
import { LearningTab } from '../LearningTab';
import { NodePanel } from '../LineageTab';
import { LineageTree } from '../LineageTree';

// plan 05 Tasks F3/F4: static markup, like the other personality-editor tests (no interaction harness).

const node = (over: Partial<EvolutionTreeNode>): EvolutionTreeNode => ({
  id: 'aaaaaaaaaaaaaaaa',
  parentId: null,
  epoch: 0,
  depth: 0,
  status: 'root',
  reason: null,
  alphaTrain: 0.4,
  alphaHeldout: null,
  children: [],
  op: null,
  promotionState: 'none',
  live: true,
  ...over,
});

describe('LineageTree', () => {
  const nodes = [
    node({ children: ['bbbbbbbbbbbbbbbb', 'cccccccccccccccc'] }),
    node({
      id: 'bbbbbbbbbbbbbbbb',
      parentId: 'aaaaaaaaaaaaaaaa',
      status: 'admitted',
      live: false,
      alphaTrain: 0.7,
      alphaHeldout: 0.65,
    }),
    node({
      id: 'cccccccccccccccc',
      parentId: 'aaaaaaaaaaaaaaaa',
      status: 'rejected',
      live: false,
      alphaTrain: 0.3,
    }),
  ];
  const html = (selectedId: string | null) =>
    renderToStaticMarkup(createElement(LineageTree, { nodes, selectedId, onSelect: () => {} }));

  it('draws every node with a status icon and word and both score chips', () => {
    const out = html(null);
    expect(out).toContain('aaaaaaaa');
    for (const word of ['✓ live', '✓ admitted', '✗ rejected']) expect(out).toContain(word);
    expect(out).toContain('train 0.70');
    expect(out).toContain('held-out 0.65');
    expect(out).toContain('held-out —');
    expect((out.match(/class="lineage-edge"/g) ?? []).length).toBe(2);
  });

  it('marks the selected node and keeps nodes keyboard-reachable', () => {
    const out = html('bbbbbbbbbbbbbbbb');
    expect(out).toMatch(/aria-pressed="true"[^>]*class="[^"]*lineage-node-on/);
    expect((out.match(/tabindex="0"/g) ?? []).length).toBe(3);
  });

  it('uses design tokens only: no hex colour in the markup', () => {
    expect(html(null)).not.toMatch(/#[0-9a-fA-F]{3,6}\b/);
  });
});

describe('LearningTab', () => {
  const config = (personalities: string[], enabled = true) => ({
    evolution: { enabled, personalities },
  });
  function markup(builtin: boolean, personalities: string[], enabled = true): string {
    const qc = new QueryClient();
    qc.setQueryData(configKeys.all(), config(personalities, enabled));
    return renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(AntApp, null, createElement(LearningTab, { id: 'coder', builtin })),
      ),
    );
  }

  it('labels the switch and reflects the stored list', () => {
    const on = markup(false, ['coder']);
    expect(on).toContain('Evolve this personality');
    expect(on).toMatch(/aria-label="Evolve this personality"[^>]*aria-checked="true"/);
    expect(markup(false, [])).toMatch(
      /aria-label="Evolve this personality"[^>]*aria-checked="false"/,
    );
  });

  it('disables the switch for a built-in and says why', () => {
    const out = markup(true, ['coder']);
    expect(out).toMatch(/aria-label="Evolve this personality"[^>]*aria-checked="false"/);
    expect(out).toMatch(/aria-label="Evolve this personality"[^>]*disabled/);
    expect(out).toContain('Built-in personalities are not evolved');
  });

  it('points at Settings when evolution is off globally', () => {
    expect(markup(false, [], false)).toContain('Settings, Automation, Evolution');
  });
});

describe('LearningTab copy and heading', () => {
  const qc = new QueryClient();
  qc.setQueryData(configKeys.all(), { evolution: { enabled: true, personalities: [] } });
  const out = renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client: qc },
      createElement(AntApp, null, createElement(LearningTab, { id: 'coder', builtin: false })),
    ),
  );

  it('has no literal backticks and renders the command as code', () => {
    expect(out).not.toContain('`');
    expect(out).toMatch(/<code[^>]*>ethos harness<\/code>/);
  });

  it('uses the design-system section heading', () => {
    expect(out).toContain('class="settings-section-heading"');
  });
});

describe('NodePanel', () => {
  const variant = (over: { promotionState?: 'none' | 'promoted' } = {}) => ({
    row: {
      id: 'b'.repeat(64),
      personalityId: 'coder',
      parentId: 'a'.repeat(64),
      epoch: 0,
      origin: 'mutation' as const,
      status: 'admitted' as const,
      statusReason: 'better',
      promotionState: over.promotionState ?? ('none' as const),
      candidateId: null,
      createdAt: 't',
      op: { kind: 'expression.rewrite', rationale: 'Sounds surer.' },
      files: ['SOUL.md'],
    },
    lineage: [],
    latestTrain: null,
    latestHeldout: null,
    costUsd: 0.1,
    admittedFor: 'better',
    descriptor: { toolBucket: null, promptBucket: null, staticPromptBytes: null },
  });
  function panel(live: boolean): string {
    const qc = new QueryClient();
    qc.setQueryData(['evolution', 'variant', 'b'.repeat(64)], variant());
    return renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(
          AntApp,
          null,
          createElement(NodePanel, {
            personalityId: 'coder',
            nodeId: 'b'.repeat(64),
            canSendNow: false,
            canRestoreNow: false,
            parentId: null,
            live,
          }),
        ),
      ),
    );
  }

  it('shows the live variant as live, not as admitted', () => {
    expect(panel(true)).toContain('✓ live');
    expect(panel(false)).toContain('✓ admitted');
  });

  it('sets no inline font family (the page font and tokens apply)', () => {
    expect(panel(false)).not.toMatch(/font-family/i);
  });
});
