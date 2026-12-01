import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { acquireEvolutionLock, evolutionLockPath } from '../evolution';

// Plan 05 D5: one run per personality, via `acquireSentinelLock`.
const dirs: string[] = [];
const home = () => {
  const d = mkdtempSync(join(tmpdir(), 'ethos-evo-lock-'));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('acquireEvolutionLock', () => {
  it('a second acquire for the same personality returns null until released', async () => {
    const dir = home();
    const first = await acquireEvolutionLock(dir, 'sage');
    expect(first).not.toBeNull();
    expect(await acquireEvolutionLock(dir, 'sage')).toBeNull();
    await first?.release();
    const again = await acquireEvolutionLock(dir, 'sage');
    expect(again).not.toBeNull();
    await again?.release();
  });

  it('different personalities do not contend', async () => {
    const dir = home();
    const a = await acquireEvolutionLock(dir, 'sage');
    const b = await acquireEvolutionLock(dir, 'coder');
    expect(a).not.toBeNull();
    expect(b).not.toBeNull();
    await a?.release();
    await b?.release();
  });

  it('refuses an unsafe personality id', () => {
    expect(() => evolutionLockPath('/x', '../evil')).toThrow();
  });
});
