import type { Browser } from 'playwright';
import { shareUrl } from '../src/guide/deep-link';
import { GRAPH } from '../src/guide/generated/graph';
import {
  at,
  attr,
  BASE,
  centre,
  hashOf,
  newPage,
  node,
  PANEL,
  panelTitle,
  rec,
  tourStatus,
  waitFor,
  waitScene,
} from './smoke-guide-kit';
// Scenarios: deepLink and otherRoutes (moved out of smoke-guide.ts).

export async function deepLink(browser: Browser) {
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

export async function otherRoutes(browser: Browser, scene: Set<string>) {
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
