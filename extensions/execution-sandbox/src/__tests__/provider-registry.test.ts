import type { SandboxProviderFactory } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { DefaultSandboxProviderRegistry } from '../provider-registry';
import { createFakeSandboxProvider } from '../testing';

const factory: SandboxProviderFactory = () => createFakeSandboxProvider({ mode: 'memory' });

describe('DefaultSandboxProviderRegistry', () => {
  it('registers, lists, gets and unregisters', () => {
    const r = new DefaultSandboxProviderRegistry();
    r.register('fake', factory);
    r.register('acme/cloud', factory);
    expect(r.list()).toEqual(['acme/cloud', 'fake']);
    expect(r.get('fake')).toBe(factory);
    r.unregister('fake');
    expect(r.get('fake')).toBeUndefined();
    r.unregister('fake');
  });

  it('refuses a second registration under the same name', () => {
    const r = new DefaultSandboxProviderRegistry();
    r.register('fake', factory);
    expect(() => r.register('fake', factory)).toThrow(/already registered/);
  });

  it('refuses an empty or malformed name', () => {
    const r = new DefaultSandboxProviderRegistry();
    expect(() => r.register('', factory)).toThrow(/name/);
    expect(() => r.register('a/b/c', factory)).toThrow(/name/);
  });
});
