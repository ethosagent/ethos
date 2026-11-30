// Shared in-memory fixtures for the guide generator tests. Plain objects only:
// build, layout and validate are pure, so no disk is touched here.
import type { GuideSources, LayerInfo, PackageInfo } from '../guide/build';

function pkg(
  dir: string,
  deps: string[] = [],
  description = `Fixture package ${dir}.`,
): PackageInfo {
  const name = `@ethosagent/${dir.split('/').slice(1).join('-')}`;
  return { dir, name, version: '1.0.0', ...(description ? { description } : {}), deps };
}

function layer(
  name: string,
  match: string[],
  mayImport: string[] | '*',
  statement: string,
): LayerInfo {
  return { layer: name, match, mayImport, statement };
}

const words = (n: number) => Array.from({ length: n }, () => 'word').join(' ');

/** A 20-step tour over the given node ids, sized to land inside the 12–18 minute window. */
export function makeTour(ids: string[]): GuideSources['tour'] {
  const chapters = [
    { id: 'what', title: 'What it is' },
    { id: 'loop', title: 'The loop' },
    { id: 'rules', title: 'The rules' },
  ];
  const steps = Array.from({ length: 20 }, (_, i) => ({
    node: ids[i % ids.length] ?? 'agent-loop',
    chapter: chapters[i < 7 ? 0 : i < 14 ? 1 : 2]?.id ?? 'what',
    title: `Step ${i + 1}`,
    text: words(125),
  }));
  return { chapters, steps };
}

export function sampleSources(): GuideSources {
  const packages: PackageInfo[] = [
    pkg('packages/types'),
    pkg('packages/core', ['@ethosagent/types'], 'Agent loop and registries.'),
    pkg('packages/safety/redact', ['@ethosagent/types']),
    pkg('packages/wiring', [
      '@ethosagent/core',
      '@ethosagent/types',
      '@ethosagent/tools-file',
      '@ethosagent/tools-web',
      '@ethosagent/llm-anthropic',
      '@ethosagent/gateway',
      '@ethosagent/memory-md',
    ]),
    pkg('apps/ethos', ['@ethosagent/wiring', '@ethosagent/core']),
    pkg('extensions/tools-file', ['@ethosagent/types']),
    pkg('extensions/tools-web', ['@ethosagent/types']),
    pkg('extensions/tools-code', ['@ethosagent/core']),
    pkg('extensions/tools-a2a'),
    pkg('extensions/llm-anthropic', ['@ethosagent/types'], 'Anthropic provider.'),
    pkg('extensions/gateway', ['@ethosagent/core']),
    pkg('extensions/cron'),
    pkg('extensions/memory-md'),
    pkg('extensions/memory-vec'),
    pkg('extensions/memory-vault'),
  ];
  const sources: GuideSources = {
    packages,
    layers: [
      layer('app-entry', ['apps/ethos/src/index.ts'], '*', 'An app entry may compose anything.'),
      layer(
        'security-kernel',
        ['packages/safety/*/src/**'],
        ['contracts'],
        'The kernel reads contracts only.',
      ),
      layer('contracts', ['packages/types/src/**'], [], 'Contracts import nothing.'),
      layer(
        'core',
        ['packages/core/src/**'],
        ['contracts', 'security-kernel'],
        'Core never imports implementations.',
      ),
      layer(
        'extensions',
        ['extensions/*/src/**'],
        ['contracts', 'core'],
        'Extensions implement contracts.',
      ),
      layer('apps', ['apps/*/src/**'], ['contracts', 'wiring'], 'Apps go through wiring.'),
      layer('support', ['packages/*/src/**'], ['contracts'], 'Support packages stay small.'),
      layer('tests', ['**/__tests__/**'], '*', 'Tests reach anything.'),
    ],
    personalities: [
      {
        id: 'researcher',
        name: 'Researcher',
        description: 'Methodical research.',
        model: 'claude-opus-4-7',
        tools: ['web_search', 'read_file'],
      },
      {
        id: 'engineer',
        name: 'Engineer',
        description: 'Writes code.',
        model: 'claude-opus-4-7',
        tools: ['read_file', 'write_file', 'terminal'],
      },
      {
        id: 'reviewer',
        name: 'Reviewer',
        description: 'Reads, never writes.',
        model: 'claude-sonnet-4-6',
        tools: ['read_file'],
      },
      { id: 'debug', name: 'Debug', description: 'System personality.', tools: ['read_file'] },
    ],
    pages: [
      {
        relPath: 'getting-started/glossary.md',
        route: '/docs/getting-started/glossary',
        title: 'Glossary',
        description: 'The vocabulary.',
        kind: 'reference',
        section: 'getting-started',
        agent: true,
        audience: undefined,
        body: 'Run `ethos chat` to start.\n\n```bash\nethos   chat --now\n```\n',
        raw: 'Run `ethos chat` to start.\n\n```bash\nethos   chat --now\n```\n',
      },
      {
        relPath: 'getting-started/architecture.md',
        route: '/docs/getting-started/architecture',
        title: 'Architecture in 90 seconds',
        description: 'The layers.',
        kind: 'explanation',
        section: 'getting-started',
        agent: true,
        audience: undefined,
        body: 'Layers.',
        raw: 'Layers.',
      },
      {
        relPath: 'using/tools.md',
        route: '/docs/using/tools',
        title: 'Tools',
        description: 'Tool reference.',
        kind: 'reference',
        section: 'using',
        agent: true,
        audience: undefined,
        body: 'Tools.',
        raw: 'Tools.',
      },
      {
        relPath: 'using/other.md',
        route: '/docs/using/other',
        title: 'Other',
        description: 'Not allowlisted.',
        kind: 'how-to',
        section: 'using',
        agent: true,
        audience: undefined,
        body: 'Other.',
        raw: 'Other.',
      },
    ],
    authored: [
      {
        id: 'agent-loop',
        title: 'Agent loop',
        summary: 'One turn: prompt, model, tools, result.',
        body: 'The loop drains to exhaustion.',
        docs: { label: 'Architecture', href: '/docs/getting-started/architecture' },
        links: [],
        snippet: { lang: 'bash', code: 'ethos chat --now', from: '/docs/getting-started/glossary' },
        edges: [
          { to: 'pkg-core', kind: 'implements', why: 'packages/core owns AgentLoop' },
          { to: 'tools', kind: 'relates', why: 'the loop executes tools' },
        ],
      },
      {
        id: 'tools',
        title: 'Tools',
        summary: 'Tools the model can call.',
        body: 'Tools are registered per personality.',
        docs: { label: 'Tools', href: '/docs/using/tools' },
        links: [],
        edges: [{ to: 'family-tools', kind: 'implements', why: 'tools-* extensions provide them' }],
      },
      {
        id: 'dependency-law',
        title: 'Dependency law',
        summary: 'Imports point one way.',
        body: 'Types, core, extensions, apps.',
        docs: { label: 'Architecture', href: '/docs/getting-started/architecture' },
        links: [],
        edges: [{ to: 'layer-core', kind: 'relates', why: 'core is the middle layer' }],
      },
    ],
    tour: makeTour([
      'agent-loop',
      'tools',
      'dependency-law',
      'pkg-core',
      'layer-core',
      'family-tools',
    ]),
    config: {
      personalities: ['researcher', 'engineer', 'reviewer'],
      extensions: ['llm-anthropic', 'tools-code'],
      tools: [
        {
          name: 'read_file',
          summary: 'Read a file in scope.',
          docs: { label: 'Tools', href: '/docs/using/tools' },
        },
        {
          name: 'web_search',
          summary: 'Search the web.',
          docs: { label: 'Tools', href: '/docs/using/tools' },
          source: {
            label: 'View source',
            href: 'https://github.com/ethosagent/ethos/tree/main/extensions/tools-web',
          },
        },
      ],
      docs: ['/docs/getting-started/glossary', '/docs/using/tools'],
      layerDocs: {
        label: 'Architecture in 90 seconds',
        href: '/docs/getting-started/architecture',
      },
      personalityDocs: { label: 'Glossary', href: '/docs/getting-started/glossary' },
    },
  };
  return sources;
}
