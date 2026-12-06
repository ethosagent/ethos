import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC = join(__dirname, '..');

function sources(dir: string): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name === '__tests__') continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...sources(p));
    else if (e.name.endsWith('.ts')) out.push(p);
  }
  return out;
}

const callers = (needle: string) =>
  sources(SRC)
    .filter((f) => readFileSync(f, 'utf8').includes(needle))
    .map((f) => f.slice(SRC.length + 1))
    .sort();

describe('single owner of mission state', () => {
  it('only state-machine.ts calls store.updateMission', () => {
    expect(callers('updateMission(')).toEqual(['state-machine.ts']);
  });

  it('applyCharter is called only by the charter service', () => {
    expect(callers('.applyCharter(')).toEqual(['charter-service.ts']);
  });
});
