import { readdirSync, readFileSync, statSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { extname, join, resolve } from 'node:path';
import type { Browser, BrowserContext, Page } from 'playwright';
import sharp from 'sharp';
import { GRAPH } from '../src/guide/generated/graph';
import { THREE_MARKERS } from './guide/budget';

// Shared helpers for smoke-guide.ts and its scenario modules (see that file).

const PORT = 3939;
export const BASE = `http://localhost:${PORT}`;
export const buildDir = resolve(process.argv[2] ?? 'build');
export const GL_ARGS = [
  '--use-gl=angle',
  '--use-angle=swiftshader',
  '--enable-unsafe-swiftshader',
  '--ignore-gpu-blocklist',
];
export const HOST = '[data-ethos-guide-graph]';
export const PANEL = 'aside[data-placement]';
// Thresholds from the plan (D5 Performance). They stay UNVERIFIED until a run records them.
export const HEAP_MAX_MB = 80;
export const HEAP_GROWTH_MAX = 0.2;
export const GEOMETRIES_MAX = 8;
// A dim must remove at least this share of the drawn ink, and clearing it must give it back.
export const DIM_MIN_DROP = 0.05;
export const RESTORE_TOLERANCE = 0.03;
/** "<step> / <total>" as the tour bar prints it. */
const TOTAL = GRAPH.tour.steps.length;
export const at = (step: number) => `${step} / ${TOTAL}`;

interface Result {
  name: string;
  ok: boolean;
  evidence: string;
}
export const results: Result[] = [];
export const rec = (name: string, ok: boolean, evidence: string) => {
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

export function serve(dir: string): Server {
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
export function sceneChunks(dir: string): Set<string> {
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

export async function newPage(
  browser: Browser,
  opts: Parameters<Browser['newContext']>[0] = {},
): Promise<{ ctx: BrowserContext; page: Page; w: Watch }> {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, ...opts });
  const page = await ctx.newPage();
  page.setDefaultTimeout(15_000);
  return { ctx, page, w: watch(page) };
}

const host = (page: Page) => page.locator(HOST);
export const attr = (page: Page, name: string) => host(page).getAttribute(name);
export const hashOf = (page: Page) => page.evaluate(() => location.hash);
// locator.waitFor, never page.waitForSelector: that returns an ElementHandle which Playwright
// keeps alive, pinning the unmounted canvas, and the heap then looks like it leaks 3 MB per trip.
export const waitFor = (page: Page, selector: string, timeout = 15_000) =>
  page.locator(selector).first().waitFor({ timeout });
export const waitScene = (page: Page) => waitFor(page, `${HOST} canvas`, 30_000);
export const idle = (page: Page) => page.waitForTimeout(3700); // IDLE_MS is 3s in Scene3D

export async function heapMB(page: Page): Promise<number> {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Performance.enable');
  await cdp.send('HeapProfiler.collectGarbage');
  const { metrics } = await cdp.send('Performance.getMetrics');
  await cdp.detach();
  const used = metrics.find((m) => m.name === 'JSHeapUsedSize')?.value ?? 0;
  return Number((used / 1048576).toFixed(1));
}

/** Mean distance of the canvas pixels from the clear colour: how much ink is on the screen. */
export async function ink(page: Page): Promise<number> {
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
export async function pixelDiff(a: Buffer, b: Buffer): Promise<number> {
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
export async function screencast(
  page: Page,
  run: () => Promise<unknown>,
  ms: number,
): Promise<Buffer[]> {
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
export async function inBetween(frames: Buffer[]): Promise<number> {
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

export const shot = (page: Page) => page.locator(`${HOST} canvas`).screenshot({ type: 'png' });
export const panelTitle = (page: Page) =>
  page
    .locator(`${PANEL} h2`)
    .first()
    .textContent()
    .then((t) => t ?? '');
export const tourStatus = (page: Page) =>
  page.locator('section[aria-label="Guided tour"] p').first();
export const centre = async (page: Page) => {
  const box = await page.locator(`${HOST} canvas`).boundingBox();
  if (!box) throw new Error('canvas has no box');
  return { x: box.x + box.width / 2, y: box.y + box.height / 2, box };
};
export const node = (id: string) => {
  const n = GRAPH.nodes.find((g) => g.id === id);
  if (!n) throw new Error(`no node ${id}`);
  return n;
};
