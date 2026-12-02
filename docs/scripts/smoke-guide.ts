// Optional LOCAL smoke for /guide (plan T8, G2 condition). Not in CI.
//   pnpm --filter docs build && pnpm --filter docs smoke:guide
// Serves build/ on :3939 and drives the real GuideApp (not a stub scene) in chromium.
// Env: ETHOS_SMOKE_CHROMIUM = path to a chromium or headless-shell binary (else Playwright's own).
// Exit 1 when any check fails. Without a browser it prints the install hint and exits 0.

import { type Browser, chromium } from 'playwright';
import { GRAPH } from '../src/guide/generated/graph';
import { SECTION_IDS } from '../src/guide/kinds';
import { focusSet } from '../src/guide/neighbours';
import { clusterStats } from '../src/guide/spatial';
import { deepLink, otherRoutes } from './smoke-guide-deeplink';
import {
  at,
  attr,
  BASE,
  buildDir,
  centre,
  DIM_MIN_DROP,
  GEOMETRIES_MAX,
  GL_ARGS,
  HEAP_GROWTH_MAX,
  HEAP_MAX_MB,
  HOST,
  hashOf,
  heapMB,
  idle,
  inBetween,
  ink,
  newPage,
  node,
  PANEL,
  panelTitle,
  pixelDiff,
  RESTORE_TOLERANCE,
  rec,
  results,
  sceneChunks,
  screencast,
  serve,
  shot,
  tourStatus,
  waitFor,
  waitScene,
} from './smoke-guide-kit';

// ---------- scenarios ----------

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
