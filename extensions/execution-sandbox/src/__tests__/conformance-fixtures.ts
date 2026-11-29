// Fake git remote fixtures for the contract kit tests (not a test file itself).
import type { SandboxProvider } from '@ethosagent/types';
import type { ConformanceSeedFixture } from '../conformance';
import {
  createFakeSandboxProvider,
  type FakeSandboxOptions,
  type FakeSandboxProvider,
} from '../testing';

export const SEED_URL = 'https://git.example/kit.git';
export const SEED_TOKEN = 'ghp_conformance_token_1';
const C1 = '1'.repeat(40);
const C2 = '2'.repeat(40);

export const remotes = () => ({
  [SEED_URL]: { branches: { main: C1 }, files: { 'README.md': 'kit\n' }, token: SEED_TOKEN },
});

export function fakeFactory(opts: Omit<FakeSandboxOptions, 'gitRemotes'>) {
  return () => createFakeSandboxProvider({ ...opts, gitRemotes: remotes() });
}

export function seedFixture(
  over: Partial<ConformanceSeedFixture> = {},
): () => ConformanceSeedFixture {
  return () => {
    let commit = C1;
    return {
      url: SEED_URL,
      ref: 'main',
      token: SEED_TOKEN,
      resolveRemoteRef: async () => commit,
      advance: (provider: SandboxProvider) => {
        commit = C2;
        (provider as FakeSandboxProvider).control?.setRemoteCommit(SEED_URL, 'main', C2, {
          'README.md': 'kit v2\n',
        });
        return C2;
      },
      ...over,
    };
  };
}
