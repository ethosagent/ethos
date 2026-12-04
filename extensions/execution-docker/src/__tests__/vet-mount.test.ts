import { mkdirSync, mkdtempSync, realpathSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ForbiddenMountError, vetBindMountSource } from '../index';

const root = realpathSync(mkdtempSync(join(tmpdir(), 'vet-mount-')));
const home = join(root, 'ethos-home');
mkdirSync(home);
mkdirSync(join(root, 'ws'));

describe('vetBindMountSource', () => {
  it('accepts a plain workspace', () => {
    expect(() => vetBindMountSource(join(root, 'ws'), { ethosHome: home })).not.toThrow();
  });

  it('refuses the forbidden roots, lexically and through a symlink (F5)', () => {
    expect(() => vetBindMountSource('/proc/self', { ethosHome: home })).toThrow(
      ForbiddenMountError,
    );
    symlinkSync('/dev', join(root, 'to-proc'));
    expect(() => vetBindMountSource(join(root, 'to-proc'), { ethosHome: home })).toThrow(
      ForbiddenMountError,
    );
  });

  it('refuses the ethos home, a symlink to it, a path inside it and a parent that holds it', () => {
    symlinkSync(home, join(root, 'to-home'));
    mkdirSync(join(home, 'sub'));
    for (const p of [home, join(root, 'to-home'), join(home, 'sub'), root]) {
      expect(() => vetBindMountSource(p, { ethosHome: home })).toThrow(ForbiddenMountError);
    }
  });

  it('denyEthosHome:false skips only the home check (staging dirs may live under it)', () => {
    expect(() =>
      vetBindMountSource(join(home, 'sub'), { ethosHome: home, denyEthosHome: false }),
    ).not.toThrow();
    expect(() => vetBindMountSource('/proc', { ethosHome: home, denyEthosHome: false })).toThrow(
      ForbiddenMountError,
    );
  });
});
