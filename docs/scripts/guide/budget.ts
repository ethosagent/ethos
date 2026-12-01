import { gzipSync } from 'node:zlib';

// The pure half of check-guide-budget.ts (plan D7). Everything here takes strings and numbers,
// so guide-budget.test.ts needs no build. The CLI reads `build/` and calls checkGuide.

const KB = 1024;

/** D7, measured at T8: see the plan for the numbers these were fixed from. */
export const BUDGET = {
  shellGz: 40 * KB,
  sceneGz: 240 * KB,
  dataGz: 45 * KB,
  htmlRaw: 350 * KB,
} as const;

/** Literals that survive minification (T1S). The old `ForceGraph3D` string does not. */
export const THREE_MARKERS = ['THREE.WebGLRenderer', '__THREE__', '__initialFixedPos'] as const;

/** Nothing on any other route may load these. `ZodError` is for HTML-referenced scripts only. */
export const OTHER_ROUTE_MARKERS = [
  ...THREE_MARKERS,
  'data-ethos-guide-graph',
  'ZodError',
] as const;

/**
 * Shared-bundle growth is checked as presence, not bytes: main.js and the landing chunk must hold
 * no guide or three code at all. A byte baseline pinned to one commit goes stale on every
 * unrelated change to main.js.
 */
const SHARED_MARKERS = [
  ...THREE_MARKERS,
  'data-ethos-guide-graph',
  'Every section, in text',
  'Click a section to focus it',
] as const;

const SCENE_MARKERS = ['data-ethos-guide-graph', ...THREE_MARKERS] as const;
// GuideIndex's heading, only in the route chunk (which also holds GRAPH).
const ROUTE_MARKERS = ['Every section, in text'] as const;
// Legend copy, only in the GuideApp (shell) chunk.
const SHELL_MARKERS = ['Click a section to focus it'] as const;
// The landing row added at T8.
const LANDING_MARKERS = ['Open the map'] as const;

export interface Chunk {
  file: string;
  text: string;
  raw: number;
  gz: number;
}

export interface Row {
  check: string;
  measured: string;
  budget: string;
  ok: boolean;
}

export interface BudgetInput {
  /** Every file in build/assets/js. */
  chunks: Chunk[];
  guideHtmlBytes: number;
  /** For each sampled non-guide route, the chunks its HTML references plus main and runtime. */
  otherRoutes: { route: string; chunks: Chunk[] }[];
}

export function makeChunk(file: string, text: string): Chunk {
  const raw = Buffer.byteLength(text);
  return { file, text, raw, gz: gzipSync(text, { level: 9 }).length };
}

/** Script URLs an HTML page references: `<script src>` and script preloads, each once. */
export function referencedScripts(html: string): string[] {
  const out: string[] = [];
  const add = (url: string | undefined) => {
    if (url && !out.includes(url)) out.push(url);
  };
  for (const tag of html.match(/<(?:script|link)\b[^>]*>/g) ?? []) {
    const src = /\bsrc=["']?([^"'\s>]+)/.exec(tag)?.[1];
    if (tag.startsWith('<script')) {
      add(src);
      continue;
    }
    const href = /\bhref=["']?([^"'\s>]+)/.exec(tag)?.[1];
    if (/\b(?:as=["']?script|rel=["']?modulepreload)/.test(tag)) add(href);
  }
  return out.filter((u) => u.endsWith('.js'));
}

export function findMarkers(text: string, markers: readonly string[]): string[] {
  return markers.filter((m) => text.includes(m));
}

/** `/`, `/docs` and five docs pages spread evenly through the sorted list; never `/guide`. */
export function sampleRoutes(htmlFiles: string[]): string[] {
  const routeOf = (f: string) =>
    `/${f.replace(/(^|\/)index\.html$/, '')}`.replace(/\/$/, '') || '/';
  const files = [...htmlFiles].sort();
  const head = ['index.html', 'docs/index.html'].filter((f) => files.includes(f));
  const deep = files.filter((f) => /^docs\/.+\/index\.html$/.test(f));
  const picked =
    deep.length <= 5 ? deep : [0, 1, 2, 3, 4].map((i) => deep[Math.floor((i * deep.length) / 5)]);
  return [...head, ...picked].filter((f): f is string => f !== undefined).map(routeOf);
}

const sum = (cs: Chunk[]) => cs.reduce((n, c) => n + c.gz, 0);
const kb = (n: number) => `${(n / KB).toFixed(1)} KB`;
const names = (cs: Chunk[]) => cs.map((c) => c.file).join(', ');

function atMost(check: string, measured: number, budget: number, detail = ''): Row {
  return {
    check,
    measured: `${kb(measured)}${detail}`,
    budget: `<= ${kb(budget)}`,
    ok: measured <= budget,
  };
}

export function checkGuide(input: BudgetInput): Row[] {
  const { chunks } = input;
  const has = (c: Chunk, markers: readonly string[]) => findMarkers(c.text, markers).length > 0;
  const scene = chunks.filter((c) => has(c, SCENE_MARKERS));
  const route = chunks.filter((c) => has(c, ROUTE_MARKERS) && !scene.includes(c));
  const shell = chunks.filter(
    (c) => has(c, SHELL_MARKERS) && !scene.includes(c) && !route.includes(c),
  );
  const landing = chunks.filter((c) => has(c, LANDING_MARKERS) && !scene.includes(c));
  const main = chunks.filter((c) => /^main\.[^/]*\.js$/.test(c.file));

  const rows: Row[] = [];
  // Without this a renamed literal would leave a class empty and every size check would pass on 0.
  const found = { route, shell, '3D': scene, landing, main };
  rows.push({
    check: 'chunk classes found',
    measured: Object.entries(found)
      .map(([k, v]) => `${k} ${v.length}`)
      .join(', '),
    budget: 'each >= 1',
    ok: Object.values(found).every((v) => v.length > 0),
  });
  rows.push(atMost('shell chunks (gz)', sum(shell), BUDGET.shellGz, ` (${names(shell)})`));
  rows.push(atMost('3D chunks (gz)', sum(scene), BUDGET.sceneGz, ` (${scene.length} files)`));
  // GRAPH ships inside the route chunk with the page and GuideIndex, so this bounds the data above.
  rows.push(atMost('data, route chunk (gz)', sum(route), BUDGET.dataGz, ` (${names(route)})`));
  rows.push(atMost('/guide HTML (raw)', input.guideHtmlBytes, BUDGET.htmlRaw));

  const leaks = input.otherRoutes.flatMap(({ route: r, chunks: cs }) =>
    cs.flatMap((c) => {
      const hit = findMarkers(c.text, OTHER_ROUTE_MARKERS);
      return hit.length > 0 ? [`${r}: ${c.file} has ${hit.join(', ')}`] : [];
    }),
  );
  const scanned = new Set(input.otherRoutes.flatMap((r) => r.chunks.map((c) => c.file))).size;
  rows.push({
    check: 'graph code on other routes',
    measured:
      leaks.length === 0
        ? `0 hits (${input.otherRoutes.length} routes, ${scanned} files)`
        : leaks.join('; '),
    budget: '0 hits',
    ok: leaks.length === 0 && input.otherRoutes.length > 0,
  });

  // The lazy Algolia chunk holds zod, so only the guide's own chunks are scanned.
  const zod = [...route, ...shell, ...scene].filter((c) => c.text.includes('ZodError'));
  rows.push({
    check: 'zod in /guide chunks',
    measured: zod.length === 0 ? '0 hits' : names(zod),
    budget: '0 hits',
    ok: zod.length === 0,
  });

  const clean = (check: string, cs: Chunk[]): Row => {
    const hits = cs.flatMap((c) => {
      const hit = findMarkers(c.text, SHARED_MARKERS);
      return hit.length > 0 ? [`${c.file} has ${hit.join(', ')}`] : [];
    });
    return {
      check,
      measured: hits.length === 0 ? `0 hits (${cs.length} files)` : hits.join('; '),
      budget: '0 hits',
      ok: cs.length > 0 && hits.length === 0,
    };
  };
  rows.push(clean('main.js has no guide or three code', main));
  rows.push(clean('landing chunk has no guide or three code', landing));
  return rows;
}

export function formatTable(rows: Row[]): string {
  const w = (pick: (r: Row) => string) => Math.max(...rows.map((r) => pick(r).length));
  const [a, b, c] = [w((r) => r.check), w((r) => r.measured), w((r) => r.budget)];
  return rows
    .map(
      (r) =>
        `${r.ok ? 'PASS' : 'FAIL'}  ${r.check.padEnd(a)}  ${r.measured.padEnd(b)}  ${r.budget.padEnd(c)}`,
    )
    .join('\n');
}

export function summarise(rows: Row[]): string {
  const bad = rows.filter((r) => !r.ok).length;
  return bad === 0
    ? `check:guide-budget: ${rows.length}/${rows.length} checks pass`
    : `check:guide-budget: FAIL ${bad} of ${rows.length} checks`;
}
