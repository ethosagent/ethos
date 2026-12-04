import { describe, expect, it } from 'vitest';
import { KeyLanes } from '../key-lanes';

const chains = (l: KeyLanes) => (l as unknown as { chains: Map<string, unknown> }).chains;

describe('KeyLanes', () => {
  it('drops a key’s chain once its tail settles, and keeps a newer one', async () => {
    const lanes = new KeyLanes();
    await lanes.serial('a', async () => 1);
    await expect(lanes.serial('b', async () => Promise.reject(new Error('x')))).rejects.toThrow();
    await new Promise((r) => setTimeout(r, 0));
    expect(chains(lanes).size).toBe(0);

    let release: () => void = () => undefined;
    const first = lanes.serial('a', () => new Promise<void>((r) => (release = r)));
    const second = lanes.serial('a', async () => 2);
    await new Promise((r) => setTimeout(r, 0));
    release();
    await first;
    expect(chains(lanes).size).toBe(1);
    await expect(second).resolves.toBe(2);
    await new Promise((r) => setTimeout(r, 0));
    expect(chains(lanes).size).toBe(0);
  });
});
