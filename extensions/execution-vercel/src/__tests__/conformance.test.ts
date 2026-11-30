// The shared contract kit, unchanged, over the Vercel provider and a mocked SDK client
// (plan 08 S6, Task 2.3). Every non-live case runs; the live egress cases skip by design
// (`live: false`). A seed fixture (a fake git remote behind the mock) runs the seed cases,
// including the no-credential one.
import { runSandboxProviderConformance } from '@ethosagent/execution-sandbox/conformance';
import { createVercelSandboxProvider, VERCEL_TOKEN_REF } from '../index';
import { DEFAULT_CONFIG, memorySecrets, silentLogger, TOKEN } from './helpers';
import { createMockVercel, type MockVercel } from './mock-vercel';

const URL = 'https://git.example/kit.git';
const GIT_TOKEN = 'ghp_conformance_token_vercel';
const C1 = '1'.repeat(40);
const C2 = '2'.repeat(40);

let current: MockVercel | undefined;

const makeProvider = () => {
  current = createMockVercel({
    gitRemotes: {
      [URL]: { branches: { main: C1 }, files: { 'README.md': 'kit\n' }, token: GIT_TOKEN },
    },
  });
  return createVercelSandboxProvider(
    {
      config: DEFAULT_CONFIG,
      secrets: memorySecrets({ [VERCEL_TOKEN_REF]: TOKEN }),
      logger: silentLogger,
    },
    { client: current.factory },
  );
};

runSandboxProviderConformance(
  makeProvider,
  {
    live: false,
    seed: () => {
      let commit = C1;
      return {
        url: URL,
        ref: 'main',
        token: GIT_TOKEN,
        resolveRemoteRef: async () => commit,
        advance: () => {
          commit = C2;
          current?.fake.control.setRemoteCommit(URL, 'main', C2, { 'README.md': 'kit v2\n' });
          return C2;
        },
      };
    },
  },
  'vercel (mocked SDK client)',
);
