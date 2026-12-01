import { readdirSync, readFileSync, statSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { extname, join, resolve } from 'node:path';
import { type Browser, type BrowserContext, chromium, type Page } from 'playwright';
import sharp from 'sharp';
import { shareUrl } from '../src/guide/deep-link';
import { GRAPH } from '../src/guide/generated/graph';
import { SECTION_IDS } from '../src/guide/kinds';
import { focusSet } from '../src/guide/neighbours';
import { clusterStats } from '../src/guide/spatial';
import { THREE_MARKERS } from './guide/budget';

// Optional LOCAL smoke for /guide (plan T8, G2 condition). Not in CI.
//   pnpm --filter docs build && pnpm --filter docs smoke:guide
// Serves build/ on :3939 and drives the real GuideApp (not a stub scene) in chromium.
// Env: ETHOS_SMOKE_CHROMIUM = path to a chromium or headless-shell binary (else Playwright's own).
// Exit 1 when any check fails. Without a browser it prints the install hint and exits 0.

const PORT = 3939;
const BASE = `http://localhost:${PORT}`;
const buildDir = resolve(process.argv[2] ?? 'build');
const GL_ARGS = [
  '--use-gl=angle',
  '--use-angle=swiftshader',
  '--enable-unsafe-swiftshader',
  '--ignore-gpu-blocklist',
];
const HOST = '[data-ethos-guide-graph]';
const PANEL = 'aside[data-placement]';
// Thresholds from the plan (D5 Performance). They stay UNVERIFIED until a run records them.
const HEAP_MAX_MB = 80;
const HEAP_GROWTH_MAX = 0.2;
const GEOMETRIES_MAX = 8;
// A dim must remove at least this share of the drawn ink, and clearing it must give it back.
const DIM_MIN_DROP = 0.05;
const RESTORE_TOLERANCE = 0.03;
/** "<step> / <total>" as the tour bar prints it. */
const TOTAL = GRAPH.tour.steps.length;
const at = (step: number) => `${step} / ${TOTAL}`;

interface Result {
  name: string;
  ok: boolean;
  evidence: string;
}
const results: Result[] = [];
const rec = (name: string, ok: boolean, evidence: string) => {
  results.push({ name, ok, evidence });
  // Live, so a hang shows where it stopped.
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}  ${evidence}`);
};

// ---------- static server ----------

const TYPES: Record<string, string> = {
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.html': 'text/html',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
};

function serve(dir: string): Server {
  return createServer((req, res) => {
    const path = decodeURIComponent(new URL(req.url ?? '/', BASE).pathname);
    let file = join(dir, path);
    try {
      if (statSync(file).isDirectory()) file = join(file, 'index.html');
    } catch {
      file = join(dir, path.replace(/\/$/, ''), 'index.html');
    }
    try {
      const body = readFileSync(file);
      res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream' });
      res.end(body);
    } catch {
      res.writeHead(404);
      res.end('not found');
    }
  }).listen(PORT);
}

/** Chunk files that hold three.js or the scene: none may load on a route that is not the map. */
function sceneChunks(dir: string): Set<string> {
  const js = join(dir, 'assets', 'js');
  const markers = [...THREE_MARKERS, 'data-ethos-guide-graph'];
  return new Set(
    readdirSync(js)
      .filter((f) => f.endsWith('.js'))
      .filter((f) => {
        const text = readFileSync(join(js, f), 'utf8');
        return markers.some((m) => text.includes(m));
      })
      .map((f) => `/assets/js/${f}`),
  );
}

// ---------- page helpers ----------

interface Watch {
  errors: string[];
  thirdParty: string[];
  js: Set<string>;
}

function watch(page: Page): Watch {
  const w: Watch = { errors: [], thirdParty: [], js: new Set() };
  page.on('pageerror', (e) => w.errors.push(`pageerror: ${e.message}`));
  page.on('console', (m) => {
    if (m.type() !== 'error') return;
    const url = m.location().url;
    // A font or search request that the sandbox cannot reach is not a /guide error.
    if (url && !url.startsWith(BASE)) w.thirdParty.push(`${m.text()} (${url})`);
    else w.errors.push(url ? `${m.text()} (${url.replace(BASE, '')})` : m.text());
  });
  page.on('request', (r) => {
    if (r.url().endsWith('.js')) w.js.add(r.url().replace(BASE, ''));
  });
  return w;
}

async function newPage(
  browser: Browser,
  opts: Parameters<Browser['newContext']>[0] = {},
): Promise<{ ctx: BrowserContext; page: Page; w: Watch }> {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, ...opts });
  const page = await ctx.newPage();
  page.setDefaultTimeout(15_000);
  return { ctx, page, w: watch(page) };
}

const host = (page: Page) => page.locator(HOST);
const attr = (page: Page, name: string) => host(page).getAttribute(name);
const hashOf = (page: Page) => page.evaluate(() => location.hash);
// locator.waitFor, never page.waitForSelector: that returns an ElementHandle which Playwright
// keeps alive, pinning the unmounted canvas, and the heap then looks like it leaks 3 MB per trip.
const waitFor = (page: Page, selector: string, timeout = 15_000) =>
  page.locator(selector).first().waitFor({ timeout });
const waitScene = (page: Page) => waitFor(page, `${HOST} canvas`, 30_000);
const idle = (page: Page) => page.waitForTimeout(3700); // IDLE_MS is 3s in Scene3D

async function heapMB(page: Page): Promise<number> {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Performance.enable');
  await cdp.send('HeapProfiler.collectGarbage');
  const { metrics } = await cdp.send('Performance.getMetrics');
  await cdp.detach();
  const used = metrics.find((m) => m.name === 'JSHeapUsedSize')?.value ?? 0;
  return Number((used / 1048576).toFixed(1));
}

/** Mean distance of the canvas pixels from the clear colour: how much ink is on the screen. */
async function ink(page: Page): Promise<number> {
  await page.addStyleTag({
    // Only the canvas counts: labels and every DOM overlay (panel, legend, search results) go.
    content:
      '.ink-off [data-state], .ink-off [class*="edgeLabel"], .ink-off aside, .ink-off [role="listbox"], .ink-off section[aria-label="Legend"] { visibility: hidden }',
  });
  await page.evaluate(() => document.documentElement.classList.add('ink-off'));
  const clear = (await attr(page, 'data-clear-color')) ?? '#ffffff';
  const buf = await page.locator(`${HOST} canvas`).screenshot({ type: 'png' });
  await page.evaluate(() => document.documentElement.classList.remove('ink-off'));
  const { data, info } = await sharp(buf).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const bg = [1, 3, 5].map((i) => Number.parseInt(clear.slice(i, i + 2), 16));
  let sum = 0;
  for (let i = 0; i < data.length; i += info.channels) {
    sum +=
      (Math.abs((data[i] ?? 0) - (bg[0] ?? 0)) +
        Math.abs((data[i + 1] ?? 0) - (bg[1] ?? 0)) +
        Math.abs((data[i + 2] ?? 0) - (bg[2] ?? 0))) /
      3;
  }
  return sum / (data.length / info.channels);
}

/** Share of pixels that differ visibly between two shots of the canvas. */
async function pixelDiff(a: Buffer, b: Buffer): Promise<number> {
  const [x, y] = await Promise.all(
    [a, b].map((s) => sharp(s).removeAlpha().raw().toBuffer({ resolveWithObject: true })),
  );
  if (!x || !y || x.data.length !== y.data.length) return 1;
  let differing = 0;
  for (let i = 0; i < x.data.length; i += x.info.channels) {
    const d =
      Math.abs((x.data[i] ?? 0) - (y.data[i] ?? 0)) +
      Math.abs((x.data[i + 1] ?? 0) - (y.data[i + 1] ?? 0)) +
      Math.abs((x.data[i + 2] ?? 0) - (y.data[i + 2] ?? 0));
    if (d > 48) differing++;
  }
  return differing / (x.data.length / x.info.channels);
}

/** Frames the compositor produced while `run` and the following `ms` went by (CDP screencast). */
async function screencast(page: Page, run: () => Promise<unknown>, ms: number): Promise<Buffer[]> {
  const cdp = await page.context().newCDPSession(page);
  const frames: Buffer[] = [];
  cdp.on('Page.screencastFrame', (f) => {
    frames.push(Buffer.from(f.data, 'base64'));
    cdp.send('Page.screencastFrameAck', { sessionId: f.sessionId }).catch(() => undefined);
  });
  await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 60, everyNthFrame: 1 });
  await page.waitForTimeout(400);
  const before = frames.length;
  await run();
  await page.waitForTimeout(ms);
  await cdp.send('Page.stopScreencast');
  await cdp.detach();
  // The last frame before `run` is the start picture.
  return frames.slice(Math.max(0, before - 1));
}

/**
 * Frames still a third of the whole movement away from both the first and the last picture: the
 * camera was mid-flight. A cut leaves none (T8: 0 against 4 for the 240 ms tween); the one or two
 * frames after a cut are the labels settling and sit well inside a third.
 */
async function inBetween(frames: Buffer[]): Promise<number> {
  const first = frames[0];
  const last = frames[frames.length - 1];
  if (!first || !last) return 0;
  // The map area only: the panel at the right is not the camera.
  const crop = async (b: Buffer) =>
    sharp(b).extract({ left: 120, top: 160, width: 720, height: 640 }).png().toBuffer();
  const [cf, cl] = await Promise.all([crop(first), crop(last)]);
  const whole = await pixelDiff(cf, cl);
  let between = 0;
  for (const f of frames.slice(1, -1)) {
    const c = await crop(f);
    if ((await pixelDiff(c, cf)) > whole / 3 && (await pixelDiff(c, cl)) > whole / 3) between++;
  }
  return between;
}

const shot = (page: Page) => page.locator(`${HOST} canvas`).screenshot({ type: 'png' });
const panelTitle = (page: Page) =>
  page
    .locator(`${PANEL} h2`)
    .first()
    .textContent()
    .then((t) => t ?? '');
const tourStatus = (page: Page) => page.locator('section[aria-label="Guided tour"] p').first();
const centre = async (page: Page) => {
  const box = await page.locator(`${HOST} canvas`).boundingBox();
  if (!box) throw new Error('canvas has no box');
  return { x: box.x + box.width / 2, y: box.y + box.height / 2, box };
};
const node = (id: string) => {
  const n = GRAPH.nodes.find((g) => g.id === id);
  if (!n) throw new Error(`no node ${id}`);
  return n;
};

// ---------- scenarios ----------

async function deepLink(browser: Browser) {
  const { ctx, page, w } = await newPage(browser);
  await ctx.grantPermissions(['clipboard-read', 'clipboard-write']);
  const n = node('section-loop');

  await page.goto(`${BASE}/guide`);
  await waitScene(page);
  rec(
    'load /guide: one h1, canvas, no tour bar (TR-1)',
    (await page.locator('h1').count()) === 1 &&
      (await page.locator('section[aria-label="Guided tour"]').count()) === 0,
    `h1=${await page.locator('h1').count()}, tour bars=${await page.locator('section[aria-label="Guided tour"]').count()}`,
  );

  await page.goto(`${BASE}/guide#${n.id}`);
  await waitFor(page, PANEL);
  await page.waitForTimeout(600);
  const missing: string[] = [];
  const panel = page.locator(PANEL);
  const text = await panel.textContent().then((t) => t ?? '');
  if ((await panelTitle(page)) !== n.title) missing.push('title');
  if ((await panel.locator('[data-field=kind]').count()) === 0) missing.push('section badge');
  if (!text.includes(n.lead)) missing.push('lead');
  if (n.docs && (await panel.locator(`a[href="${n.docs.href}"]`).count()) === 0) {
    missing.push('docs link');
  }
  if (n.source && (await panel.locator(`a[href="${n.source.href}"]`).count()) === 0) {
    missing.push('source link');
  }
  const members = await panel.locator('[data-field=members] li').count();
  if (members !== (n.members ?? []).length) {
    missing.push(`members ${members} != ${(n.members ?? []).length}`);
  }
  const linked = await panel.locator('[data-field=connections] li').count();
  const incident = GRAPH.edges.filter(
    (e) => e.kind === 'connects' && (e.source === n.id || e.target === n.id),
  ).length;
  if (linked !== incident) missing.push(`connected sections ${linked} != ${incident}`);
  if ((await panel.getByRole('button', { name: 'Copy link' }).count()) === 0) missing.push('copy');
  if ((await panel.getByRole('button', { name: 'Close panel' }).count()) === 0)
    missing.push('close');
  rec(
    `deep link /guide#${n.id} opens the hub panel with every field (CP-1..5, CP-8)`,
    missing.length === 0,
    missing.length === 0
      ? `title "${n.title}", ${members} members, ${linked} connected sections, docs+source+copy+close`
      : `missing: ${missing.join(', ')}`,
  );

  const focus = await page.evaluate(() => {
    const a = document.activeElement;
    return { tag: a?.tagName, inPanel: a?.closest('aside') !== null, text: a?.textContent };
  });
  rec(
    'focus moves into the panel heading (CP-9)',
    focus.tag === 'H2' && focus.inPanel && focus.text === n.title,
    `activeElement=${focus.tag} "${focus.text}"`,
  );
  const target = (await attr(page, 'data-camera-target')) ?? '';
  const [tx, ty, tz] = target.split(',').map(Number);
  rec(
    'camera flies to the node (CP-7)',
    Math.abs((tx ?? 1e9) - n.x) < 1 &&
      Math.abs((ty ?? 1e9) - n.y) < 1 &&
      Math.abs((tz ?? 1e9) - n.z) < 1,
    `data-camera-target=${target}; node=${n.x},${n.y},${n.z}`,
  );

  // Copy link reads back through the real clipboard.
  await panel.getByRole('button', { name: 'Copy link' }).click();
  const clip = await page.evaluate(() => navigator.clipboard.readText());
  rec(
    'Copy link puts the deep link on the clipboard (CP-8)',
    clip === shareUrl('https://ethosagent.ai', n.id),
    `clipboard="${clip}"`,
  );

  // A snippet node: every optional field of the panel.
  const withSnippet = GRAPH.nodes.find((g) => g.snippet);
  if (withSnippet) {
    await page.goto(`${BASE}/guide#${withSnippet.id}`);
    await waitFor(page, `${PANEL} [data-field=snippet]`);
    rec(
      'deep link to a node with a snippet shows it (F11)',
      (await page
        .locator(`${PANEL} [data-field=snippet] code`)
        .textContent()
        .then((t) => t ?? '')) === withSnippet.snippet?.code,
      `node ${withSnippet.id}`,
    );
  }

  // Canvas click on the centred node; hover tooltip.
  const m = node('agent-loop');
  await page.goto(`${BASE}/guide#agent-loop`);
  await waitFor(page, PANEL);
  await page.waitForTimeout(700);
  await page.keyboard.press('Escape');
  await page.waitForTimeout(200);
  const c = await centre(page);
  await page.mouse.move(c.x + 2, c.y + 2);
  await page.mouse.move(c.x, c.y);
  await page.waitForTimeout(300);
  const tip = await page.evaluate(() => {
    const el = [...document.querySelectorAll('.float-tooltip-kap')].find(
      (e) => (e as HTMLElement).style.display !== 'none' && e.textContent,
    );
    return el?.textContent ?? '';
  });
  rec(
    'hover shows the tooltip (CP-22)',
    tip.includes(m.title) && tip.includes(m.lead),
    `tooltip="${tip.slice(0, 80)}"`,
  );
  await page.mouse.click(c.x, c.y);
  await waitFor(page, PANEL, 3000).catch(() => undefined);
  await page.waitForTimeout(300);
  const clicked = await page.locator(PANEL).count();
  const afterClick = clicked ? await panelTitle(page) : '';
  const act = await page.evaluate(() => document.activeElement?.tagName);
  rec(
    'clicking a node on the canvas opens the panel and moves focus into it (CP-6/9)',
    clicked > 0 && afterClick === m.title && act === 'H2',
    `panel="${afterClick}", activeElement=${act}, hash=${await hashOf(page)}`,
  );

  // Neighbour click, then browser Back through the trail.
  const first = await page.locator(`${PANEL} [data-field=neighbours] button`).first();
  const firstText = (await first.textContent().then((t) => t ?? '')).split('\n')[0] ?? '';
  await first.click();
  await page.waitForTimeout(400);
  const hashB = await hashOf(page);
  const titleB = await panelTitle(page);
  // A second hop, so the trail has three entries.
  const rows = page.locator(`${PANEL} [data-field=neighbours] button`);
  let hashC = hashB;
  for (let i = 0; i < (await rows.count()) && hashC === hashB; i++) {
    await rows.nth(i).click();
    await page.waitForTimeout(300);
    hashC = await hashOf(page);
  }
  rec(
    'a neighbour click opens that neighbour (CP-4)',
    hashB !== '' && hashB !== '#agent-loop' && titleB.length > 0,
    `clicked "${firstText.trim()}" -> ${hashB} "${titleB}"`,
  );
  const scrolled = await page.evaluate(() => Math.round(scrollY));
  rec(
    'opening nodes never scrolls the page down to the text index (T6a scroll risk)',
    scrolled === 0,
    `scrollY=${scrolled} after the canvas click and two neighbour clicks`,
  );
  await page.goBack();
  await page.waitForTimeout(400);
  const back1 = await hashOf(page);
  await page.goBack();
  await page.waitForTimeout(400);
  const back2 = await hashOf(page);
  rec(
    'browser Back walks the trail (CP-14)',
    back1 === hashB && back2 === '#agent-loop' && (await panelTitle(page)) === m.title,
    `trail ${hashC} <- ${back1} <- ${back2}; panel "${await panelTitle(page)}"`,
  );

  // #index and back.
  await page.evaluate(() => {
    location.hash = '#index';
  });
  await page.waitForTimeout(400);
  const closedAtIndex = (await page.locator(PANEL).count()) === 0;
  await page.goBack();
  await page.waitForTimeout(500);
  const reopened = (await page.locator(PANEL).count()) > 0 ? await panelTitle(page) : '';
  rec(
    '#index closes the panel, Back reopens the node',
    closedAtIndex && reopened === m.title && (await hashOf(page)) === '#agent-loop',
    `at #index panel closed=${closedAtIndex}; after Back: hash=${await hashOf(page)}, panel="${reopened}"`,
  );

  // Esc chain.
  await page.goto(`${BASE}/guide#agent-loop`);
  await waitFor(page, PANEL);
  await page.getByRole('button', { name: 'Start tour', exact: true }).click();
  await page.waitForTimeout(500);
  const tourOn = (await page.locator('section[aria-label="Guided tour"]').count()) === 1;
  await page.keyboard.press('/');
  await page.keyboard.type('zzzz');
  await page.waitForTimeout(200);
  const searchBox = page.getByRole('combobox', { name: 'Search the map' });
  const typed = await searchBox.inputValue();
  await page.keyboard.press('Escape');
  await page.waitForTimeout(200);
  const e1 = {
    query: await searchBox.inputValue(),
    tour: await page.locator('section[aria-label="Guided tour"]').count(),
    panel: await page.locator(PANEL).count(),
  };
  await page.keyboard.press('Escape');
  await page.waitForTimeout(300);
  const e2 = {
    tour: await page.locator('section[aria-label="Guided tour"]').count(),
    panel: await page.locator(PANEL).count(),
    hash: await hashOf(page),
  };
  await page.keyboard.press('Escape');
  await page.waitForTimeout(300);
  const e3 = { panel: await page.locator(PANEL).count(), hash: await hashOf(page) };
  await page.keyboard.press('Escape');
  await page.waitForTimeout(300);
  const e4 = { panel: await page.locator(PANEL).count(), hash: await hashOf(page) };
  rec(
    'Esc chain: search, then tour (panel stays), then panel, then nothing (CP-6, TR-4)',
    tourOn &&
      typed === 'zzzz' &&
      e1.query === '' &&
      e1.tour === 1 &&
      e1.panel === 1 &&
      e2.tour === 0 &&
      e2.panel === 1 &&
      !e2.hash.startsWith('#tour') &&
      e3.panel === 0 &&
      e3.hash === '' &&
      e4.panel === 0 &&
      e4.hash === '',
    `1) query ""/tour ${e1.tour}/panel ${e1.panel}; 2) tour ${e2.tour}/panel ${e2.panel}/hash ${e2.hash}; 3) panel ${e3.panel}/hash "${e3.hash}"; 4) panel ${e4.panel}/hash "${e4.hash}"`,
  );

  // Edge click.
  await page.goto(`${BASE}/guide#agent-loop`);
  await waitFor(page, PANEL);
  await page.waitForTimeout(800);
  const labels = await page.evaluate(() =>
    [...document.querySelectorAll(`[data-ethos-guide-graph] div`)]
      .filter(
        (e) => e.className.includes('edgeLabel') && (e as HTMLElement).style.display !== 'none',
      )
      .map((e) => {
        const r = e.getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
      }),
  );
  let edge: { hover: string; hash: string; label: string } | null = null;
  const hoverText = () =>
    page.evaluate(() => document.querySelector('p[class*="edgeHover"]')?.textContent ?? '');
  // The label sits on the edge midpoint, but edges cross: take the first label whose midpoint
  // hovers an edge, then click there.
  for (const pt of labels) {
    await page.mouse.move(pt.x - 4, pt.y - 4);
    await page.mouse.move(pt.x, pt.y);
    await page.waitForTimeout(250);
    const hover = await hoverText();
    if (!hover) continue;
    await page.mouse.click(pt.x, pt.y);
    await page.waitForTimeout(600);
    if ((await page.locator('aside[aria-label="Link details"]').count()) > 0) {
      edge = {
        hover,
        hash: await hashOf(page),
        label: (await page.locator('aside[aria-label="Link details"]').count()) > 0 ? 'edge' : '',
      };
      break;
    }
  }
  const sourceTitle = edge?.hover.split(' → ')[0] ?? '';
  const sourceId = GRAPH.nodes.find((g) => g.title === sourceTitle)?.id ?? '?';
  rec(
    'edge click: the hash moves to the source node and edge mode survives (CP-20)',
    edge !== null && edge.hash === `#${sourceId}` && edge.label === 'edge',
    edge
      ? `${labels.length} edge labels; hover "${edge.hover.slice(0, 70)}"; hash ${edge.hash}; "Link details" panel still open`
      : `${labels.length} edge labels, no edge hit`,
  );

  rec(
    'console: zero errors during the desktop scenarios',
    w.errors.length === 0,
    `${w.errors.length} errors${w.errors.length ? `: ${w.errors.join(' | ')}` : ''}; ${w.thirdParty.length} third-party failures ignored`,
  );
  await ctx.close();
}

async function otherRoutes(browser: Browser, scene: Set<string>) {
  const { ctx, page, w } = await newPage(browser);
  for (const route of ['/', '/docs', '/docs/getting-started/glossary']) {
    await page.goto(`${BASE}${route}`);
    await page.waitForLoadState('networkidle');
  }
  const hits = [...w.js].filter((u) => scene.has(u));
  rec(
    'other routes (/, /docs, a docs page) request no three.js or scene chunk',
    hits.length === 0 && w.js.size > 0,
    `${w.js.size} scripts requested, ${hits.length} scene chunks (${scene.size} exist in build)`,
  );
  // Client-side navigation into the map loads them, so the check above is not vacuous.
  await page.getByRole('link', { name: 'Map', exact: true }).first().click();
  await waitScene(page);
  const after = [...w.js].filter((u) => scene.has(u));
  rec(
    'navbar "Map" opens /guide and then loads the scene chunks',
    new URL(page.url()).pathname === '/guide' && after.length > 0,
    `url ${page.url()}, ${after.length} scene chunks loaded after the click`,
  );
  // Landing row entry points.
  await page.goto(`${BASE}/`);
  const open = page.getByRole('link', { name: 'Open the map' });
  const tour = page.getByRole('link', { name: 'Take the tour' });
  rec(
    'landing row links to /guide and /guide#tour',
    (await open.getAttribute('href')) === '/guide' &&
      (await tour.getAttribute('href')) === '/guide#tour',
    `${await open.getAttribute('href')} , ${await tour.getAttribute('href')}`,
  );
  await tour.click();
  await tourStatus(page)
    .waitFor({ timeout: 15_000 })
    .catch(() => undefined);
  rec(
    `landing "Take the tour" starts the tour at ${at(1)}`,
    (await tourStatus(page).count()) > 0 &&
      (
        await tourStatus(page)
          .textContent()
          .then((t) => t ?? '')
      ).includes(at(1)),
    `status="${
      (await tourStatus(page).count()) > 0
        ? await tourStatus(page)
            .textContent()
            .then((t) => t ?? '')
        : 'none'
    }", hash=${await hashOf(page)}`,
  );
  rec(
    'console: zero errors on the route round trip',
    w.errors.length === 0,
    `${w.errors.length} errors${w.errors.length ? `: ${w.errors.join(' | ')}` : ''}`,
  );
  await ctx.close();
}

async function tourRun(browser: Browser) {
  const { ctx, page, w } = await newPage(browser);
  await page.goto(`${BASE}/guide`);
  await waitScene(page);
  await page.getByRole('button', { name: 'Start tour', exact: true }).click();
  await page.waitForTimeout(500);
  const targets = [await attr(page, 'data-camera-target')];
  const statuses = [
    await tourStatus(page)
      .textContent()
      .then((t) => t ?? ''),
  ];
  for (let i = 0; i < 3; i++) {
    await page.getByRole('button', { name: 'Next', exact: true }).click();
    await page.waitForTimeout(450);
    targets.push(await attr(page, 'data-camera-target'));
    statuses.push(
      await tourStatus(page)
        .textContent()
        .then((t) => t ?? ''),
    );
  }
  const hash4 = await hashOf(page);
  rec(
    `tour: Start, Next x3 -> ${at(4)}, the camera target changes each step (TR-3)`,
    statuses[3]?.includes(at(4)) === true &&
      hash4 === '#tour-4' &&
      new Set(targets).size === targets.length,
    `${statuses[3]}; hash ${hash4}; ${new Set(targets).size}/${targets.length} distinct targets`,
  );
  await page
    .locator('section[aria-label="Guided tour"]')
    .getByRole('button', { name: 'Back', exact: true })
    .click();
  await page.waitForTimeout(400);
  const back = await tourStatus(page)
    .textContent()
    .then((t) => t ?? '');
  await page.getByRole('button', { name: 'Next', exact: true }).click();
  await page.waitForTimeout(400);
  rec(`tour: Back returns to ${at(3)}`, back.includes(at(3)), back);
  await page.reload();
  await waitScene(page);
  await tourStatus(page).waitFor({ timeout: 15_000 });
  const resumed = await tourStatus(page)
    .textContent()
    .then((t) => t ?? '');
  rec(
    `reload on #tour-4 resumes the tour at ${at(4)}`,
    resumed.includes(at(4)) && (await hashOf(page)) === '#tour-4',
    `${resumed}; hash ${await hashOf(page)}`,
  );
  await page
    .locator('body')
    .click({ position: { x: 5, y: 5 } })
    .catch(() => undefined);
  await page.keyboard.press('ArrowRight');
  await page.waitForTimeout(400);
  const right = await tourStatus(page)
    .textContent()
    .then((t) => t ?? '');
  await page.keyboard.press('ArrowLeft');
  await page.waitForTimeout(400);
  const left = await tourStatus(page)
    .textContent()
    .then((t) => t ?? '');
  rec(
    `tour keys: ArrowRight ${at(5)}, ArrowLeft ${at(4)} (TR-4)`,
    right.includes(at(5)) && left.includes(at(4)),
    `${right} -> ${left}`,
  );
  await page.getByRole('button', { name: 'End tour' }).click();
  await page.waitForTimeout(400);
  rec(
    'End tour keeps the panel open (TR-5)',
    (await page.locator('section[aria-label="Guided tour"]').count()) === 0 &&
      (await page.locator(PANEL).count()) === 1,
    `tour bars ${await page.locator('section[aria-label="Guided tour"]').count()}, panels ${await page.locator(PANEL).count()}, hash ${await hashOf(page)}`,
  );
  rec(
    'console: zero errors during the tour',
    w.errors.length === 0,
    `${w.errors.length} errors${w.errors.length ? `: ${w.errors.join(' | ')}` : ''}`,
  );
  await ctx.close();
}

async function dimming(browser: Browser) {
  const { ctx, page, w } = await newPage(browser);
  await page.goto(`${BASE}/guide`);
  await waitScene(page);
  await page.keyboard.press('/'); // stops the auto-rotate for good
  const claimed = await page.evaluate(() => ({
    docsearch: document.querySelectorAll('.DocSearch-Container').length,
    active: document.activeElement?.getAttribute('aria-label') ?? document.activeElement?.tagName,
  }));
  rec(
    '"/" focuses the map search and does not open DocSearch',
    claimed.docsearch === 0 && claimed.active === 'Search the map',
    `DocSearch modals=${claimed.docsearch}, activeElement=${claimed.active}`,
  );
  await idle(page); // search must also draw after the loop idled
  const base = await ink(page);
  await page.keyboard.type('loop');
  await page.waitForTimeout(600);
  const searched = await ink(page);
  const options = await page.getByRole('option').count();
  await page.keyboard.press('Escape');
  await page.waitForTimeout(600);
  const cleared = await ink(page);
  rec(
    'search "/" dims non-matches, clearing restores (NV-3)',
    searched < base * (1 - DIM_MIN_DROP) && Math.abs(cleared - base) / base < RESTORE_TOLERANCE,
    `ink ${base.toFixed(2)} -> ${searched.toFixed(2)} (${(((searched - base) / base) * 100).toFixed(1)}%) -> ${cleared.toFixed(2)}; ${options} options`,
  );
  await idle(page);
  // Plan D8: a legend entry focuses its section; everything else dims, its members get labels.
  const hub = node('section-safety');
  await page.getByRole('button', { name: 'Legend' }).click();
  await page
    .locator('section[aria-label="Legend"] button[aria-pressed]', { hasText: hub.title })
    .first()
    .click();
  await page.waitForTimeout(900);
  const expectDim = GRAPH.nodes.filter(
    (g) => g.kind === 'section' && focusSet(GRAPH, hub.id, 1).dim.has(g.id),
  ).length;
  // Not ink: the camera flies in to frame the cluster, so meshes grow on screen. The dim is
  // read from the hub labels instead: the six other sections go to data-state="dim".
  const opened = (await page.locator(PANEL).count()) ? await panelTitle(page) : '';
  const labels = await page.evaluate(
    (ids) => ({
      dimHubs: document.querySelectorAll('[data-kind="section"][data-state="dim"]').length,
      members: [...document.querySelectorAll('[data-kind="concept"]')].filter(
        (e) =>
          (e as HTMLElement).style.display !== 'none' &&
          e.getAttribute('data-state') !== 'hidden' &&
          ids.includes(e.textContent ?? ''),
      ).length,
    }),
    (hub.members ?? []).map((id) => node(id).title),
  );
  await page.keyboard.press('Escape');
  await page.waitForTimeout(600);
  const restored = await page.evaluate(
    () => document.querySelectorAll('[data-kind="section"][data-state="dim"]').length,
  );
  rec(
    `legend: clicking "${hub.title}" focuses that section, dims the rest and labels its members`,
    opened === hub.title &&
      expectDim > 0 &&
      labels.dimHubs === expectDim &&
      labels.members === (hub.members ?? []).length &&
      restored === 0,
    `panel "${opened}"; ${labels.dimHubs} other hubs dim (want ${expectDim}: hubs linked to it stay lit), ${labels.members}/${(hub.members ?? []).length} member labels; after Esc ${restored} dim`,
  );
  rec('console: zero errors while dimming', w.errors.length === 0, `${w.errors.length} errors`);
  await ctx.close();
}

// Plan D8: at rest the seven section labels are on and every concept label is off.
async function labelsAtRest(browser: Browser) {
  const { ctx, page, w } = await newPage(browser);
  await page.goto(`${BASE}/guide`);
  await waitScene(page);
  await page.keyboard.press('Shift'); // ends the auto-rotate
  await idle(page);
  // A string, not a function: tsx's keepNames helper (`__name`) does not exist in the page.
  const shown: { sections: number; concepts: number; hubSize: number } =
    await page.evaluate(`(() => {
    const visible = (kind) =>
      [...document.querySelectorAll('[data-kind="' + kind + '"][data-state]')].filter(
        (e) => e.style.display !== 'none' && e.getAttribute('data-state') !== 'hidden',
      ).length;
    const hub = document.querySelector('[data-kind="section"][data-state]');
    return {
      sections: visible('section'),
      concepts: visible('concept'),
      hubSize: hub ? Number.parseFloat(getComputedStyle(hub).fontSize) : 0,
    };
  })()`);
  rec(
    'at rest: every section label is on and larger, every concept label is off (plan D8)',
    shown.sections === SECTION_IDS.length && shown.concepts === 0 && shown.hubSize >= 14,
    `${shown.sections} section labels, ${shown.concepts} concept labels, hub label ${shown.hubSize}px`,
  );
  rec('console: zero errors at rest', w.errors.length === 0, `${w.errors.length} errors`);
  await ctx.close();
}

/** The computed layout, no browser: no two section clusters' bounding spheres may touch. */
function layoutSeparation() {
  const stats = clusterStats(GRAPH);
  rec(
    'layout: section clusters never overlap; hubs sit 4+ cluster radii apart (plan D8)',
    stats.separated && stats.minHubDistance >= 4 * stats.maxClusterRadius,
    `min hub distance ${stats.minHubDistance.toFixed(1)}, max cluster radius ${stats.maxClusterRadius.toFixed(1)} (${(stats.minHubDistance / stats.maxClusterRadius).toFixed(1)}x)`,
  );
}

async function themeAndReset(browser: Browser) {
  const { ctx, page, w } = await newPage(browser);
  await page.goto(`${BASE}/guide#section-loop`);
  await waitFor(page, PANEL);
  await idle(page);
  const before = {
    clear: await attr(page, 'data-clear-color'),
    theme: await page.evaluate(() => document.documentElement.getAttribute('data-theme')),
    label: await page.evaluate(() => {
      const el = document.querySelector('[data-state]:not([data-state=hidden])');
      return el ? getComputedStyle(el).color : '';
    }),
    geometries: Number(await attr(page, 'data-geometries')),
  };
  await page.locator('button[class*="toggleButton"]').first().click();
  await idle(page);
  const after = {
    clear: await attr(page, 'data-clear-color'),
    theme: await page.evaluate(() => document.documentElement.getAttribute('data-theme')),
    label: await page.evaluate(() => {
      const el = document.querySelector('[data-state]:not([data-state=hidden])');
      return el ? getComputedStyle(el).color : '';
    }),
  };
  rec(
    'theme flip changes the canvas clear colour and a label colour',
    before.theme !== after.theme && before.clear !== after.clear && before.label !== after.label,
    `theme ${before.theme} -> ${after.theme}; clear ${before.clear} -> ${after.clear}; label ${before.label} -> ${after.label}`,
  );
  rec(
    `renderer.info.memory.geometries <= ${GEOMETRIES_MAX} (data-geometries)`,
    before.geometries > 0 && before.geometries <= GEOMETRIES_MAX,
    `data-geometries=${before.geometries}`,
  );
  await page.locator('button[class*="toggleButton"]').first().click();
  await idle(page);

  // Drag a node, Reset view: the picture equals a plain Fit.
  await page.goto(`${BASE}/guide#section-loop`);
  await waitFor(page, PANEL);
  await page.waitForTimeout(800);
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Fit', exact: true }).click();
  await page.waitForTimeout(900);
  const reference = await shot(page);
  const c = await centre(page);
  await page.goto(`${BASE}/guide#section-loop`);
  await waitFor(page, PANEL);
  await page.waitForTimeout(800);
  await page.keyboard.press('Escape');
  await page.waitForTimeout(300);
  await page.mouse.move(c.x, c.y);
  await page.mouse.down();
  await page.mouse.move(c.x + 140, c.y + 60, { steps: 12 });
  await page.mouse.up();
  await page.waitForTimeout(400);
  const dragged = await shot(page);
  await page.getByRole('button', { name: 'Reset view' }).click();
  await page.waitForTimeout(1000);
  const reset = await shot(page);
  const moved = await pixelDiff(reference, dragged);
  const restored = await pixelDiff(reference, reset);
  rec(
    'drag a node, Reset view -> the picture equals a plain Fit (NV-4)',
    moved > 0.002 && restored < moved / 2 && restored < 0.005,
    `differs from Fit after drag ${(moved * 100).toFixed(2)}%, after Reset ${(restored * 100).toFixed(2)}% of pixels`,
  );
  rec(
    'console: zero errors in theme and reset runs',
    w.errors.length === 0,
    `${w.errors.length} errors`,
  );
  await ctx.close();
}

async function viewports(browser: Browser, noGl: Browser, scene: Set<string>) {
  // 900x800: bottom sheet over the map.
  {
    const { ctx, page, w } = await newPage(browser, { viewport: { width: 900, height: 800 } });
    await page.goto(`${BASE}/guide#section-loop`);
    await waitFor(page, PANEL);
    const placement = await page.locator(PANEL).getAttribute('data-placement');
    rec(
      '900x800: the panel is a bottom sheet over the map (CP-10)',
      placement === 'sheet' && (await page.locator(`${HOST} canvas`).count()) === 1,
      `data-placement=${placement}, canvases ${await page.locator(`${HOST} canvas`).count()}`,
    );
    rec('console: zero errors at 900x800', w.errors.length === 0, `${w.errors.length} errors`);
    await ctx.close();
  }
  // 375px: list mode, bottom sheet, no scene chunk, swipe.
  {
    const { ctx, page, w } = await newPage(browser, {
      viewport: { width: 375, height: 812 },
      deviceScaleFactor: 2,
      hasTouch: true,
      isMobile: true,
    });
    await page.goto(`${BASE}/guide`);
    await waitFor(page, '[data-view=list]');
    await page.waitForLoadState('networkidle');
    const scenes = [...w.js].filter((u) => scene.has(u));
    rec(
      '375px: list view, no canvas, no three.js chunk requested (D1)',
      (await page.locator('canvas').count()) === 0 && scenes.length === 0,
      `canvases ${await page.locator('canvas').count()}, scene chunks requested ${scenes.length} of ${w.js.size} scripts`,
    );
    const rows = page.locator('[data-row]');
    await rows.first().click();
    await waitFor(page, PANEL);
    rec(
      '375px: tapping a row opens the bottom sheet (CP-10, MB-1)',
      (await page.locator(PANEL).getAttribute('data-placement')) === 'sheet',
      `rows ${await rows.count()}; data-placement=${await page.locator(PANEL).getAttribute('data-placement')}`,
    );
    await page.getByRole('button', { name: 'Close panel' }).click();
    await page.getByRole('button', { name: 'Start tour', exact: true }).click();
    await waitFor(page, 'section[data-variant=stepper]');
    // A string, not a function: tsx's keepNames helper (`__name`) does not exist in the page.
    const swipe = (dx: number) =>
      page.evaluate(`(() => {
        const el = document.querySelector('section[data-variant=stepper]');
        if (!el) return;
        const touch = (x) => new Touch({ identifier: 1, target: el, clientX: x, clientY: 400 });
        el.dispatchEvent(new TouchEvent('touchstart', { bubbles: true, touches: [touch(200)], changedTouches: [touch(200)] }));
        el.dispatchEvent(new TouchEvent('touchend', { bubbles: true, touches: [], changedTouches: [touch(${200}+${dx})] }));
      })()`);
    const s0 = await tourStatus(page)
      .textContent()
      .then((t) => t ?? '');
    await swipe(-120);
    await page.waitForTimeout(300);
    const s1 = await tourStatus(page)
      .textContent()
      .then((t) => t ?? '');
    await swipe(120);
    await page.waitForTimeout(300);
    const s2 = await tourStatus(page)
      .textContent()
      .then((t) => t ?? '');
    rec(
      '375px: a swipe steps the tour (MB-1)',
      s0.includes(at(1)) && s1.includes(at(2)) && s2.includes(at(1)),
      `${s0.split(' · ').pop()} -> swipe left -> ${s1.split(' · ').slice(-2)[0]} -> swipe right -> ${s2.split(' · ').slice(-2)[0]}`,
    );
    // Show details: the stepper card opens the sheet for the current stop (T9).
    await page.getByRole('button', { name: 'Show details' }).click();
    await waitFor(page, PANEL);
    const sheet = {
      placement: await page.locator(PANEL).getAttribute('data-placement'),
      fields: await page
        .locator(`${PANEL} [data-field]`)
        .evaluateAll((els) => els.map((e) => e.getAttribute('data-field'))),
      title: await panelTitle(page),
    };
    const want = ['kind', 'lead', 'tour-stop', 'members', 'links'];
    rec(
      '375px: Show details opens the sheet with the panel fields for the current stop (T9)',
      sheet.placement === 'sheet' && want.every((f) => sheet.fields.includes(f)),
      `placement=${sheet.placement}, "${sheet.title}", fields ${sheet.fields.join(',')}`,
    );
    // G3: Close on the details sheet hides the sheet; it must not end the tour.
    await page.getByRole('button', { name: 'Close panel' }).click();
    await page.locator(PANEL).waitFor({ state: 'detached' });
    await page.getByRole('button', { name: 'Next', exact: true }).click();
    await page.waitForTimeout(300);
    const before = await tourStatus(page)
      .textContent()
      .then((t) => t ?? '');
    await page.getByRole('button', { name: 'Show details' }).click();
    await waitFor(page, PANEL);
    await page.getByRole('button', { name: 'Close panel' }).click();
    await page.locator(PANEL).waitFor({ state: 'detached' });
    const after = await tourStatus(page)
      .textContent()
      .then((t) => t ?? '');
    const stepperShown = await page.locator('section[data-variant=stepper]').isVisible();
    rec(
      '375px: Show details then Close keeps the tour on the same step with the stepper visible (G3)',
      before.includes(at(2)) && after === before && stepperShown,
      `before "${before.split(' · ').slice(-2)[0]}", after "${after.split(' · ').slice(-2)[0]}", stepper visible ${stepperShown}`,
    );
    rec('console: zero errors at 375px', w.errors.length === 0, `${w.errors.length} errors`);
    await ctx.close();
  }
  // Reduced motion: no auto-rotate, fly-to is an instant cut.
  for (const reduced of [false, true]) {
    const { ctx, page, w } = await newPage(browser, {
      reducedMotion: reduced ? 'reduce' : 'no-preference',
    });
    await page.goto(`${BASE}/guide`);
    await waitScene(page);
    await page.waitForTimeout(1500);
    const a = await shot(page);
    await page.waitForTimeout(1000);
    const b = await shot(page);
    const rotating = await pixelDiff(a, b);
    // A key press ends the auto-rotate for good. Then a zoom is camera motion and nothing else:
    // no focus change, no panel, so any in-between frame is the camera tween.
    await page.keyboard.press('Shift');
    await idle(page);
    const recorded = await screencast(page, () => page.keyboard.press('+'), 1500);
    const steps = await inBetween(recorded);
    if (reduced) {
      rec(
        'reduced motion: no auto-rotate, fly-to is an instant cut (TR-9)',
        rotating < 0.001 && steps === 0,
        `auto-rotate changed ${(rotating * 100).toFixed(2)}% of pixels in 1 s; ${recorded.length} screencast frames after the zoom key, ${steps} between the start and the end picture`,
      );
    } else {
      rec(
        'control (no preference): the same page rotates and flies in several frames',
        rotating > 0.001 && steps > 0,
        `auto-rotate changed ${(rotating * 100).toFixed(2)}%; ${recorded.length} screencast frames after the zoom key, ${steps} between the start and the end picture`,
      );
    }
    rec(
      `console: zero errors (reducedMotion=${reduced})`,
      w.errors.length === 0,
      `${w.errors.length} errors`,
    );
    await ctx.close();
  }
  // No WebGL.
  {
    const { ctx, page, w } = await newPage(noGl);
    await page.goto(`${BASE}/guide`);
    await waitFor(page, '[data-view=list]', 30_000);
    await page.waitForLoadState('networkidle');
    const notice = await page.locator('[role=status]').allInnerTexts();
    const scenes = [...w.js].filter((u) => scene.has(u));
    rec(
      'no WebGL: list view, notice, no scene chunk (ST-3)',
      notice.some((t) => t.includes('cannot draw the 3D map')) &&
        (await page.locator('canvas').count()) === 0 &&
        scenes.length === 0,
      `notice "${notice.find((t) => t.includes('3D')) ?? ''}", canvases ${await page.locator('canvas').count()}, scene chunks ${scenes.length}`,
    );
    rec('console: zero errors without WebGL', w.errors.length === 0, `${w.errors.length} errors`);
    await ctx.close();
  }
}

async function heap(browser: Browser) {
  const { ctx, page, w } = await newPage(browser);
  await page.goto(`${BASE}/guide#section-loop`);
  await waitFor(page, PANEL);
  await idle(page);
  const afterLoad = await heapMB(page);
  const geometries = Number(await attr(page, 'data-geometries'));
  rec(
    `JS heap after load <= ${HEAP_MAX_MB} MB`,
    afterLoad <= HEAP_MAX_MB,
    `${afterLoad} MB (geometries ${geometries})`,
  );
  const trip = async () => {
    await page.locator('a.navbar__brand').click();
    await page.waitForFunction(() => location.pathname === '/');
    await page.waitForTimeout(500);
    const canvasesAway = await page.locator(`${HOST} canvas`).count();
    await page.getByRole('link', { name: 'Map', exact: true }).first().click();
    await waitScene(page);
    await page.waitForTimeout(1500);
    return {
      canvasesAway,
      canvasesBack: await page.locator(`${HOST} canvas`).count(),
      heap: await heapMB(page),
    };
  };
  const warm = await trip();
  const trips = [];
  for (let i = 0; i < 3; i++) trips.push(await trip());
  const last = trips[trips.length - 1]?.heap ?? 0;
  const growth = (last - warm.heap) / warm.heap;
  rec(
    `heap growth < ${HEAP_GROWTH_MAX * 100}% over 3 round trips after one warm-up (baseline after the warm-up trip)`,
    growth < HEAP_GROWTH_MAX,
    `warm-up ${warm.heap} MB; trips ${trips.map((t) => t.heap).join(' / ')} MB; growth ${(growth * 100).toFixed(1)}%`,
  );
  rec(
    'leaving /guide removes the canvas, returning mounts exactly one',
    [warm, ...trips].every((t) => t.canvasesAway === 0 && t.canvasesBack === 1),
    `canvases away ${[warm, ...trips].map((t) => t.canvasesAway).join(',')}; back ${[warm, ...trips].map((t) => t.canvasesBack).join(',')}`,
  );
  rec(
    'console: zero errors across the round trips',
    w.errors.length === 0,
    `${w.errors.length} errors${w.errors.length ? `: ${w.errors.join(' | ')}` : ''}`,
  );
  await ctx.close();
}

// ---------- main ----------

async function main(): Promise<number> {
  // Needs no browser, so it runs (and counts) even when chromium is missing.
  layoutSeparation();
  const server = serve(buildDir);
  const scene = sceneChunks(buildDir);
  const executablePath = process.env.ETHOS_SMOKE_CHROMIUM;
  let browser: Browser | null = null;
  let noGl: Browser | null = null;
  try {
    try {
      browser = await chromium.launch({ executablePath, args: GL_ARGS });
      noGl = await chromium.launch({
        executablePath,
        args: ['--disable-gpu', '--disable-webgl', '--disable-3d-apis'],
      });
    } catch (e) {
      console.log(
        `smoke:guide skipped: no browser (${e instanceof Error ? e.message.split('\n')[0] : 'launch failed'}).\nRun: pnpm exec playwright install chromium (or set ETHOS_SMOKE_CHROMIUM)`,
      );
      return results.every((r) => r.ok) ? 0 : 1;
    }
    if (!browser || !noGl) return 0;
    const [chrome, bare] = [browser, noGl];
    const only = process.env.SMOKE_ONLY?.split(',');
    const scenarios: [string, () => Promise<void>][] = [
      ['deepLink', () => deepLink(chrome)],
      ['otherRoutes', () => otherRoutes(chrome, scene)],
      ['tour', () => tourRun(chrome)],
      ['dimming', () => dimming(chrome)],
      ['labels', () => labelsAtRest(chrome)],
      ['theme', () => themeAndReset(chrome)],
      ['viewports', () => viewports(chrome, bare, scene)],
      ['heap', () => heap(chrome)],
    ];
    // SMOKE_ONLY=heap,tour runs just those, to re-run one scenario.
    for (const [name, run] of scenarios) {
      if (!only || only.includes(name)) await run();
    }
  } finally {
    await browser?.close();
    await noGl?.close();
    server.close();
  }
  const width = Math.max(...results.map((r) => r.name.length));
  for (const r of results) {
    console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name.padEnd(width)}  ${r.evidence}`);
  }
  const failed = results.filter((r) => !r.ok).length;
  console.log(`smoke:guide: ${results.length - failed}/${results.length} checks pass`);
  return failed === 0 ? 0 : 1;
}

main().then(
  (code) => process.exit(code),
  (e: unknown) => {
    console.log(`smoke:guide crashed: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
    process.exit(1);
  },
);
