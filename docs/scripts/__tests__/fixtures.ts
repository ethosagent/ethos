// Shared in-memory fixtures for the guide generator tests. Plain objects only:
// build, layout and validate are pure, so no disk is touched here.

import { SECTION_IDS } from '../../src/guide/kinds';
import type { AuthoredNodeInfo, GuideSources, SectionConfig } from '../guide/build';
import type { PageInfo } from '../guide/pages';

const words = (n: number) => Array.from({ length: n }, () => 'word').join(' ');

/** A 10-step tour over the given node ids, sized to land inside the reading-time window. */
export function makeTour(ids: string[]): GuideSources['tour'] {
  const chapters = [
    { id: 'what', title: 'What it is' },
    { id: 'loop', title: 'The loop' },
    { id: 'rules', title: 'The rules' },
  ];
  const steps = Array.from({ length: 10 }, (_, i) => ({
    node: ids[i % ids.length] ?? 'agent-loop',
    chapter: chapters[i < 3 ? 0 : i < 7 ? 1 : 2]?.id ?? 'what',
    title: `Step ${i + 1}`,
    text: words(80),
  }));
  return { chapters, steps };
}

function page(relPath: string, route: string, title: string, raw = `${title}.`): PageInfo {
  return {
    relPath,
    route,
    title,
    description: `${title}.`,
    kind: 'reference',
    section: relPath.split('/')[0] ?? '_root',
    agent: true,
    audience: undefined,
    body: raw,
    raw,
  };
}

const ARCH = { label: 'Architecture', href: '/docs/getting-started/architecture' };

export function concept(id: string, over: Partial<AuthoredNodeInfo> = {}): AuthoredNodeInfo {
  return {
    id,
    title: id.charAt(0).toUpperCase() + id.slice(1).replaceAll('-', ' '),
    lead: `What ${id} is, in plain words.`,
    summary: `${id} in one line.`,
    body: `${id} body.`,
    docs: ARCH,
    links: [],
    where: [],
    related: [],
    ...over,
  };
}

/** One concept per section, plus a second loop concept and a glossary, with cross-section links. */
export function sampleSources(): GuideSources {
  const members: Record<(typeof SECTION_IDS)[number], string[]> = {
    start: ['glossary'],
    personality: ['soul'],
    loop: ['agent-loop', 'memory'],
    models: ['tools'],
    channels: ['gateway'],
    safety: ['kernel'],
    architecture: ['dependency-law'],
  };
  const sections: SectionConfig[] = SECTION_IDS.map((id) => ({
    id,
    title: `Section ${id}`,
    lead: `What the ${id} section does.`,
    members: members[id],
  }));
  const authored: AuthoredNodeInfo[] = [
    concept('agent-loop', {
      title: 'Agent loop',
      snippet: { lang: 'bash', code: 'ethos chat --now', from: '/docs/getting-started/glossary' },
      where: [
        { path: 'packages/core/src/agent-loop.ts', why: 'The `AgentLoop` class', type: 'file' },
        { path: 'packages/core', why: 'Core', type: 'dir' },
      ],
      related: [
        { to: 'tools', why: 'the loop executes tools' },
        { to: 'memory', why: 'the loop reads memory' },
        { to: 'soul', why: 'the prompt starts with SOUL.md' },
      ],
    }),
    concept('memory', { title: 'Memory' }),
    concept('tools', {
      title: 'Tools',
      docs: { label: 'Tools', href: '/docs/using/tools' },
      related: [{ to: 'kernel', why: 'tool calls pass the kernel' }],
    }),
    concept('soul', {
      title: 'SOUL.md',
      related: [{ to: 'tools', why: 'prose never grants a tool' }],
    }),
    concept('gateway', { title: 'Gateway', related: [{ to: 'agent-loop', why: 'runs turns' }] }),
    concept('kernel', { title: 'Safety kernel' }),
    concept('dependency-law', { title: 'Dependency law' }),
    concept('glossary', {
      title: 'Glossary',
      terms: [
        { term: 'Memory', see: 'memory', text: 'What an agent keeps between sessions.' },
        { term: 'Turn', text: 'One message in, one reply out.' },
      ],
    }),
  ];
  return {
    pages: [
      page(
        'getting-started/glossary.md',
        '/docs/getting-started/glossary',
        'Glossary',
        'Run `ethos chat` to start.\n\n```bash\nethos   chat --now\n```\n',
      ),
      page('getting-started/architecture.md', '/docs/getting-started/architecture', 'Architecture'),
      page('using/tools.md', '/docs/using/tools', 'Tools'),
    ],
    authored,
    tour: makeTour(['overview', 'section-loop', 'agent-loop', 'tools', 'glossary']),
    config: {
      root: { title: 'Ethos', lead: 'The whole map.', docs: ARCH },
      sections,
    },
  };
}
