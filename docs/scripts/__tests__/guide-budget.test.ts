import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  BUDGET,
  type BudgetInput,
  type Chunk,
  checkGuide,
  findMarkers,
  makeChunk,
  OTHER_ROUTE_MARKERS,
  referencedScripts,
  sampleRoutes,
  summarise,
} from '../guide/budget';

// D7 / T8: the pure half of check-guide-budget.ts. The CLI only reads files and calls these.

/** About `n` bytes after gzip: random base64 does not compress below ~75%. */
const heavy = (gz: number) => randomBytes(Math.ceil((gz / 0.76) * 0.75)).toString('base64');

const THREE = 'x;Error("THREE.WebGLRenderer: lost");y;"__THREE__";z;__initialFixedPos';
const chunk = (file: string, text: string): Chunk => makeChunk(file, text);

function healthy(): BudgetInput {
  const chunks = [
    chunk('main.aaa.js', 'main code'),
    chunk('runtime~main.bbb.js', 'runtime'),
    chunk('route.js', 'Every section, in text'),
    chunk('shell.js', 'Click a section to focus it'),
    chunk('scene.js', `data-ethos-guide-graph ${THREE}`),
    chunk('landing.js', 'Open the map'),
    chunk('algolia.js', 'ZodError invalid_union'),
  ];
  const shared = [chunks[0], chunks[1]].filter((c): c is Chunk => c !== undefined);
  return {
    chunks,
    guideHtmlBytes: 200_000,
    otherRoutes: [
      { route: '/', chunks: shared },
      { route: '/docs', chunks: shared },
    ],
  };
}
const failed = (input: BudgetInput) => checkGuide(input).filter((r) => !r.ok);

describe('referencedScripts', () => {
  it('reads unquoted and quoted script src and script preloads, once each', () => {
    const html = [
      '<link rel=preload as=image href=/img/favicon.svg />',
      '<link rel="preload" as="script" href="/assets/js/a.js">',
      '<script src=/assets/js/runtime~main.1.js></script>',
      '<script src="/assets/js/main.2.js" defer></script>',
      '<script src=/assets/js/main.2.js></script>',
      '<link rel=stylesheet href=/assets/css/styles.css>',
      '<script type=application/ld+json>{"a":1}</script>',
    ].join('\n');
    expect(referencedScripts(html)).toEqual([
      '/assets/js/a.js',
      '/assets/js/runtime~main.1.js',
      '/assets/js/main.2.js',
    ]);
  });
});

describe('findMarkers', () => {
  it('returns the markers present, in marker order', () => {
    expect(findMarkers('a __THREE__ b THREE.WebGLRenderer', OTHER_ROUTE_MARKERS)).toEqual([
      'THREE.WebGLRenderer',
      '__THREE__',
    ]);
    expect(findMarkers('nothing here', OTHER_ROUTE_MARKERS)).toEqual([]);
  });
});

describe('sampleRoutes', () => {
  const pages = [
    'index.html',
    'guide/index.html',
    ...Array.from({ length: 40 }, (_, i) => `docs/p${String(i).padStart(2, '0')}/index.html`),
    'docs/index.html',
  ];
  it('takes the landing page, /docs and five spread docs pages, never /guide', () => {
    const routes = sampleRoutes(pages);
    expect(routes).toHaveLength(7);
    expect(routes.slice(0, 2)).toEqual(['/', '/docs']);
    expect(routes).not.toContain('/guide');
    expect(new Set(routes).size).toBe(7);
  });
  it('is deterministic whatever order the files arrive in', () => {
    expect(sampleRoutes([...pages].reverse())).toEqual(sampleRoutes(pages));
  });
  it('returns fewer routes when the build has fewer pages', () => {
    expect(sampleRoutes(['index.html', 'docs/a/index.html'])).toEqual(['/', '/docs/a']);
  });
});

describe('checkGuide', () => {
  it('passes a healthy build, with one row per budget', () => {
    const rows = checkGuide(healthy());
    expect(rows.filter((r) => !r.ok)).toEqual([]);
    const names = rows.map((r) => r.check);
    for (const want of [
      'shell chunks (gz)',
      '3D chunks (gz)',
      'data, route chunk (gz)',
      '/guide HTML (raw)',
      'graph code on other routes',
      'zod in /guide chunks',
      'main.js has no guide or three code',
      'landing chunk has no guide or three code',
    ]) {
      expect(names).toContain(want);
    }
  });

  it('fails when a three marker reaches a chunk another route loads', () => {
    const input = healthy();
    const leaky = chunk('main.aaa.js', 'main code __initialFixedPos');
    input.otherRoutes = [{ route: '/docs/x', chunks: [leaky] }];
    const bad = failed(input);
    expect(bad.map((r) => r.check)).toContain('graph code on other routes');
    expect(bad.find((r) => r.check === 'graph code on other routes')?.measured).toContain(
      '/docs/x',
    );
  });

  it('fails when the shell is over 40 KB gz, and when the 3D chunks pass 240 KB gz', () => {
    const input = healthy();
    input.chunks = input.chunks.map((c) =>
      c.file === 'shell.js'
        ? chunk('shell.js', `Click a section to focus it ${heavy(BUDGET.shellGz + 4096)}`)
        : c.file === 'scene.js'
          ? chunk('scene.js', `data-ethos-guide-graph ${THREE} ${heavy(BUDGET.sceneGz + 4096)}`)
          : c,
    );
    const bad = failed(input).map((r) => r.check);
    expect(bad).toContain('shell chunks (gz)');
    expect(bad).toContain('3D chunks (gz)');
  });

  it('sums every chunk of a class, not just the largest', () => {
    const input = healthy();
    const half = heavy(Math.ceil(BUDGET.shellGz * 0.6));
    input.chunks = [
      ...input.chunks.filter((c) => c.file !== 'shell.js'),
      chunk('shell.js', `Click a section to focus it ${half}`),
      chunk('shell2.js', `Click a section to focus it ${half}`),
    ];
    expect(failed(input).map((r) => r.check)).toContain('shell chunks (gz)');
  });

  it('fails when the route chunk (the data upper bound) is over 45 KB gz', () => {
    const input = healthy();
    input.chunks = input.chunks.map((c) =>
      c.file === 'route.js'
        ? chunk('route.js', `Every section, in text ${heavy(BUDGET.dataGz + 4096)}`)
        : c,
    );
    expect(failed(input).map((r) => r.check)).toContain('data, route chunk (gz)');
  });

  it('fails when the /guide HTML passes 350 KB raw', () => {
    const input = healthy();
    input.guideHtmlBytes = BUDGET.htmlRaw + 1;
    expect(failed(input).map((r) => r.check)).toContain('/guide HTML (raw)');
  });

  it('scopes zod to the /guide chunks: the lazy Algolia chunk may hold it, the shell may not', () => {
    expect(failed(healthy())).toEqual([]);
    const input = healthy();
    input.chunks = input.chunks.map((c) =>
      c.file === 'shell.js' ? chunk('shell.js', 'Click a section to focus it ZodError') : c,
    );
    expect(failed(input).map((r) => r.check)).toContain('zod in /guide chunks');
  });

  it('fails instead of passing vacuously when a chunk class matches no file', () => {
    for (const drop of ['route.js', 'shell.js', 'scene.js', 'landing.js']) {
      const input = healthy();
      input.chunks = input.chunks.filter((c) => c.file !== drop);
      expect(failed(input).length, drop).toBeGreaterThan(0);
    }
  });

  it('fails when main.js holds a three or guide marker, whatever its size', () => {
    for (const marker of [
      'THREE.WebGLRenderer',
      'data-ethos-guide-graph',
      'Every section, in text',
    ]) {
      const input = healthy();
      input.chunks = input.chunks.map((c) =>
        c.file === 'main.aaa.js' ? chunk('main.aaa.js', `main code ${marker}`) : c,
      );
      expect(
        failed(input).map((r) => r.check),
        marker,
      ).toContain('main.js has no guide or three code');
    }
  });

  it('fails when the landing chunk holds a three or guide marker, and passes with only its own row', () => {
    expect(failed(healthy())).toEqual([]);
    const input = healthy();
    input.chunks = input.chunks.map((c) =>
      c.file === 'landing.js' ? chunk('landing.js', 'Open the map __THREE__') : c,
    );
    expect(failed(input).map((r) => r.check)).toContain('landing chunk has no guide or three code');
  });
});

describe('summarise', () => {
  it('prints one line, with the failure count', () => {
    expect(summarise([{ check: 'a', measured: '1', budget: '2', ok: true }])).toBe(
      'check:guide-budget: 1/1 checks pass',
    );
    expect(
      summarise([
        { check: 'a', measured: '3', budget: '2', ok: false },
        { check: 'b', measured: '1', budget: '2', ok: true },
      ]),
    ).toBe('check:guide-budget: FAIL 1 of 2 checks');
  });
});
