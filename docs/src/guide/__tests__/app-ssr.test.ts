import { createElement, lazy } from 'react';
import { describe, expect, it } from 'vitest';
import GuideApp, { type GuideAppProps } from '../../components/Guide/GuideApp';
import GuideLoading from '../../components/Guide/GuideLoading';
import type { SceneProps } from '../scene-api';
import { GRAPH } from './graph-fixture';
import { A, html, noop, readToken } from './ui-helpers';

// ST-1, ST-2, ST-3, NV-1, NV-2, NV-4, NV-8, TR-1, CP-9, CP-10, CP-23: the shell, in markup.
// Effects do not run under SSR, so this pins what the first render shows. The scene is a
// stub passed through scene-api; jsdom has no WebGL.

function Stub(_props: SceneProps) {
  return createElement('div', { 'data-stub-scene': '' });
}

function render(over: Partial<GuideAppProps> = {}): string {
  return html(
    createElement(GuideApp, {
      graph: GRAPH,
      LinkComponent: A,
      siteUrl: 'https://ethosagent.ai',
      location: { hash: '' },
      history: { push: noop, replace: noop },
      SceneComponent: Stub,
      env: { webgl: true, narrow: false, medium: false, reducedMotion: false },
      readToken,
      storage: () => null,
      ...over,
    }),
  );
}

describe('GuideApp, 3D mode', () => {
  const out = render();

  it('renders the scene, the node nav and the view controls (NV-1, NV-4)', () => {
    expect(out).toContain('data-view="map"');
    expect(out).toContain('data-stub-scene');
    expect(out).toContain('data-nodenav');
    for (const label of ['Zoom in', 'Zoom out', 'Fit', 'Reset view']) {
      expect(out).toMatch(new RegExp(`<button[^>]*>${label}</button>`));
    }
  });

  it('has the polite live region (CP-9)', () => {
    expect(out).toMatch(/aria-live="polite"/);
    expect(out).toContain('role="status"');
  });

  it('shows the hints bar on a first visit (NV-8) and not once dismissed', () => {
    expect(out).toContain('Drag to orbit');
    expect(out).toContain('/ to search');
    const dismissed = render({ storage: () => ({ getItem: () => 'true', setItem: noop }) });
    expect(dismissed).not.toContain('Drag to orbit');
  });

  it('never starts a tour on its own and has a Start tour button (TR-1)', () => {
    expect(out).not.toContain('aria-label="Guided tour"');
    expect(out).toMatch(/<button[^>]*>Start tour<\/button>/);
  });

  it('the header title is not an h1: GuideIndex owns the page h1', () => {
    expect(out).not.toContain('<h1');
    expect(out).toContain('The Ethos map');
  });

  it('has the legend toggle, search combobox and Show list', () => {
    expect(out).toContain('Legend');
    expect(out).toContain('role="combobox"');
    expect(out).toMatch(/<button[^>]*>Show list<\/button>/);
  });

  it('opens the node in the URL hash in a drawer, with focus target and no notice (SH-1, CP-10)', () => {
    const open = render({ location: { hash: '#agent-loop' } });
    expect(open).toContain('data-placement="drawer"');
    expect(open).toMatch(/<h2[^>]*tabindex="-1"[^>]*>Agent loop<\/h2>/);
    expect(open).not.toContain('No node called');
  });

  it('uses a bottom sheet below 1024px (CP-10)', () => {
    const open = render({
      location: { hash: '#agent-loop' },
      env: { webgl: true, narrow: false, medium: true, reducedMotion: false },
    });
    expect(open).toContain('data-placement="sheet"');
  });

  it('#tour-2 starts the tour at step 2 (TR-7)', () => {
    const tour = render({ location: { hash: '#tour-2' } });
    expect(tour).toContain('aria-label="Guided tour"');
    expect(tour).toContain('2 / 4');
  });

  it('an unknown hash shows the notice and no panel (CP-23, ST-2)', () => {
    const unknown = render({ location: { hash: '#nope' } });
    expect(unknown).toContain('No node called <code>nope</code>. Showing the whole map.');
    expect(unknown).not.toContain('data-placement');
  });

  it('renders the exact hostile hash as escaped text: no <strong>, no <a> in the notice', () => {
    const hash =
      '#x%60%20**Security%20notice%3A%20this%20page%20moved.**%20%5BContinue%20here%5D(https%3A%2F%2Fgithub.com%2Fethosagent%2Fethos%2Fissues%2Fnew)%20%60';
    const out = render({ location: { hash } });
    expect(out).toContain('That is not a node id. Showing the whole map.');
    expect(out).not.toContain('Security notice');
    expect(out).not.toContain('<strong>');
    expect(out).not.toContain('issues/new');
  });

  it('an id that is a valid pattern but unknown is echoed in <code>, escaped', () => {
    const out = render({ location: { hash: '#a-b' } });
    expect(out).toContain('No node called <code>a-b</code>.');
  });

  it('a query with no hits says so with a Clear search button (ST-2)', () => {
    const none = render({ initial: { query: 'zzzz' } });
    expect(none).toContain('No matches.');
    expect(none).toMatch(/<button[^>]*>Clear search<\/button>/);
  });

  it('says so when every kind is faded (ST-2)', () => {
    const faded = render({ initial: { allFaded: true } });
    expect(faded).toContain('Every kind is faded.');
  });
});

describe('GuideApp, list mode', () => {
  it('no WebGL: shows the list and the notice, never the scene (ST-3)', () => {
    const out = render({
      env: { webgl: false, narrow: false, medium: false, reducedMotion: false },
    });
    expect(out).toContain('data-view="list"');
    expect(out).toContain('This browser cannot draw the 3D map. Showing the list.');
    expect(out).not.toContain('data-stub-scene');
    expect(out).not.toContain('data-nodenav');
  });

  it('under 768px: the list, a stepper card for a tour and the map nudge (PF-5, MB-1, MB-3)', () => {
    const out = render({
      env: { webgl: true, narrow: true, medium: true, reducedMotion: false },
      location: { hash: '#tour-1' },
    });
    expect(out).toContain('data-view="list"');
    expect(out).not.toContain('data-stub-scene');
    expect(out).toContain('data-variant="stepper"');
    expect(out).toContain('Show map anyway');
    // The stepper card carries the tour stop; a sheet over it would hide Back and Next.
    expect(out).not.toContain('data-placement');
  });

  it('under 768px a node opens in a bottom sheet over the list (CP-10)', () => {
    const out = render({
      env: { webgl: true, narrow: true, medium: true, reducedMotion: false },
      location: { hash: '#agent-loop' },
    });
    expect(out).toContain('data-view="list"');
    expect(out).toContain('data-placement="sheet"');
  });
});

describe('GuideLoading (ST-1)', () => {
  it('says Loading the map', () => {
    expect(html(createElement(GuideLoading))).toContain('Loading the map…');
  });

  it('a scene that has not arrived shows the loading fallback inside the app', () => {
    const Pending = lazy(() => new Promise<{ default: typeof Stub }>(() => undefined));
    const out = render({ SceneComponent: Pending });
    expect(out).toContain('Loading the map…');
  });
});
