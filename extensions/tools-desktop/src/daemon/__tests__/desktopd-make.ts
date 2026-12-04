import { createDesktopd } from '../server';
import { type Harness, harness } from './harness';

export const HOME = '/home/ethos';

export function make(opts: { evalEnabled?: boolean } = {}) {
  const h = harness();
  const d = createDesktopd({
    run: h.run,
    fs: h.fs,
    now: h.now,
    sleep: h.sleep,
    evalEnabled: opts.evalEnabled ?? false,
    tmpDir: '/tmp',
    homeDir: HOME,
  });
  return { h, d };
}

export const lastXdotool = (h: Harness) =>
  [...h.calls].reverse().find((c) => c.binary === 'xdotool');
