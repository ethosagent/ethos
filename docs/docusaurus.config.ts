import type * as Preset from '@docusaurus/preset-classic';
import type { Config } from '@docusaurus/types';
import type { PrismTheme } from 'prism-react-renderer';
import jsonLdPlugin from './plugins/json-ld';
import rawMarkdownPlugin from './plugins/raw-markdown';
import threeWebgpuStubPlugin from './plugins/three-webgpu-stub';
import { SITE_URL } from './site';

// Option C code palette (mockup ethos-docs-c-classic.html): code blocks are a
// warm dark surface in BOTH color modes, so one theme serves light and dark.
// Background/foreground read the --ethos-code-* tokens from custom.css, which
// carry the dark-mode variant; token hues are the mockup's blue/green/greys.
const ethosPrismTheme: PrismTheme = {
  plain: { color: 'var(--ethos-code-fg)', backgroundColor: 'var(--ethos-code-bg)' },
  styles: [
    { types: ['comment', 'prolog', 'doctype', 'cdata'], style: { color: '#8b887c' } },
    { types: ['punctuation', 'operator'], style: { color: '#8b887c' } },
    {
      types: ['keyword', 'atrule', 'boolean', 'important', 'property', 'tag', 'constant'],
      style: { color: '#4a9eff' },
    },
    {
      types: ['string', 'char', 'attr-value', 'inserted', 'selector', 'url'],
      style: { color: '#4ade80' },
    },
    { types: ['number', 'builtin', 'variable', 'regex', 'symbol'], style: { color: '#b9b6ab' } },
    {
      types: ['function', 'attr-name', 'class-name', 'namespace'],
      style: { color: '#e8e8e6' },
    },
    { types: ['deleted'], style: { color: '#f87171' } },
  ],
};

const config: Config = {
  title: 'Ethos',
  tagline:
    'A team of AI specialists — researcher, engineer, reviewer — that remember you across Slack, Telegram, and your terminal.',
  favicon: 'img/favicon.svg',

  future: {
    v4: true,
  },

  url: SITE_URL,
  baseUrl: '/',

  organizationName: 'ethosagent',
  projectName: 'ethos',

  onBrokenLinks: 'throw',
  onBrokenAnchors: 'throw',
  markdown: {
    format: 'detect',
    hooks: {
      onBrokenMarkdownLinks: 'throw',
    },
  },

  i18n: {
    defaultLocale: 'en',
    locales: ['en'],
  },

  presets: [
    [
      'classic',
      {
        docs: {
          path: 'content',
          sidebarPath: './sidebars.ts',
          editUrl: 'https://github.com/ethosagent/ethos/tree/main/docs/',
          // Git commit date per page: shown on the page and fed to sitemap <lastmod>.
          showLastUpdateTime: true,
        },
        blog: false,
        theme: {
          customCss: './src/css/custom.css',
        },
        sitemap: {
          changefreq: 'weekly',
          priority: 0.5,
          lastmod: 'date',
        },
      } satisfies Preset.Options,
    ],
  ],

  // Phase 6 — agent-readable surface. Both plugins run at postBuild time
  // (after Docusaurus emits HTML) so they can see the canonical content
  // tree and the final route layout simultaneously.
  //
  //   ethos-raw-markdown  → mirrors every doc as <route>.md in the build dir
  //   ethos-json-ld       → injects Schema.org JSON-LD per page based on kind,
  //                         and <link rel="alternate" type="text/markdown">
  //
  // static/agent.md is the hand-written briefing for coding agents; its
  // commands and links are pinned by scripts/__tests__/agent-md.test.ts.
  // functions/_middleware.ts is a Cloudflare Pages Function (Accept:
  // text/markdown negotiation); Docusaurus never reads that directory.
  //
  // llms.txt + llms-full.txt are emitted by `tsx scripts/generate-llms.ts`,
  // wired as a `prebuild` script in package.json — sits under static/ so
  // the standard static-asset pipeline serves them at /llms.txt and
  // /llms-full.txt with no extra config.
  plugins: [
    (context) => rawMarkdownPlugin(context),
    (context) => jsonLdPlugin(context),
    (context) => threeWebgpuStubPlugin(context),
  ],

  // Landing-page display face (Bricolage Grotesque). Geist / Geist Mono are
  // loaded via the bunny.net @import in src/css/custom.css.
  headTags: [
    {
      tagName: 'link',
      attributes: { rel: 'preconnect', href: 'https://fonts.googleapis.com' },
    },
    {
      tagName: 'link',
      attributes: {
        rel: 'preconnect',
        href: 'https://fonts.gstatic.com',
        crossorigin: 'anonymous',
      },
    },
  ],
  stylesheets: [
    'https://fonts.googleapis.com/css2?family=Bricolage+Grotesque:opsz,wght@12..96,500;12..96,600;12..96,700&display=swap',
  ],

  themeConfig: {
    // Fallback for pages that don't get a per-page card rewrite (404, opt-out).
    // Real pages get their unique card via the json-ld plugin's postBuild
    // pass, sourced from `docs/static/img/og/<slug>.png` generated at prebuild.
    image: 'img/og/default.png',
    metadata: [
      {
        name: 'keywords',
        content: 'ai agent, typescript, framework, personality, llm, claude, openai',
      },
      {
        name: 'description',
        content:
          'Ethos is a TypeScript agent framework where personality is architecture — a directory of files that changes prompt, tools, memory, and model atomically.',
      },
    ],
    colorMode: {
      defaultMode: 'light',
      disableSwitch: false,
      respectPrefersColorScheme: false,
    },
    navbar: {
      title: 'ethos',
      logo: {
        alt: 'Ethos',
        src: 'img/favicon.svg',
      },
      items: [
        {
          to: '/docs',
          label: 'Docs',
          position: 'left',
        },
        {
          to: '/docs/using/quickstart',
          label: 'Use',
          position: 'left',
        },
        {
          to: '/docs/building/quickstart',
          label: 'Build',
          position: 'left',
        },
        {
          to: '/guide',
          label: 'Map',
          position: 'left',
        },
        {
          href: 'https://github.com/ethosagent/ethos',
          label: 'GitHub',
          position: 'right',
        },
      ],
    },
    footer: {
      style: 'dark',
      links: [
        {
          title: 'Docs',
          items: [
            { label: 'Use Ethos', to: '/docs/using/quickstart' },
            { label: 'Build on Ethos', to: '/docs/building/quickstart' },
            { label: 'CLI reference', to: '/docs/using/reference/cli' },
            { label: 'Glossary', to: '/docs/getting-started/glossary' },
          ],
        },
        {
          title: 'Community',
          items: [
            { label: 'GitHub', href: 'https://github.com/ethosagent/ethos' },
            { label: 'Issues', href: 'https://github.com/ethosagent/ethos/issues' },
            { label: 'Releases', href: 'https://github.com/ethosagent/ethos/releases' },
          ],
        },
      ],
      copyright: `© ${new Date().getFullYear()} Ethos · MIT License`,
    },
    prism: {
      theme: ethosPrismTheme,
      darkTheme: ethosPrismTheme,
      additionalLanguages: ['bash', 'yaml', 'typescript'],
    },
    algolia: {
      appId: 'TBNLPLTG5F',
      apiKey: '22f67c86bb52a64020f8be7e437b9ff4',
      indexName: 'ethosagentdocs',
      contextualSearch: true,
    },
  } satisfies Preset.ThemeConfig,
};

export default config;
