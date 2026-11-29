// The shared contract kit, unchanged, over the E2B provider and a mocked SDK
// client (plan 08 S6, Task 1.1). Every non-live case runs; the live egress
// cases skip by design (`live: false`). A seed fixture (a fake git remote
// behind the mock) runs the seed cases, including the no-credential one.
import { runSandboxProviderConformance } from '@ethosagent/execution-sandbox/conformance';
import { createE2BSandboxProvider, E2B_API_KEY_REF } from '../index';
import { KEY, memorySecrets, silentLogger } from './helpers';
import { createMockE2B, type MockE2B } from './mock-e2b';

const URL = 'https://git.example/kit.git';
const TOKEN = 'ghp_conformance_token_e2b';
const C1 = '1'.repeat(40);
const C2 = '2'.repeat(40);

let current: MockE2B | undefined;

const makeProvider = () => {
  current = createMockE2B({
    gitRemotes: {
      [URL]: { branches: { main: C1 }, files: { 'README.md': 'kit\n' }, token: TOKEN },
    },
  });
  return createE2BSandboxProvider(
    { config: {}, secrets: memorySecrets({ [E2B_API_KEY_REF]: KEY }), logger: silentLogger },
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
        token: TOKEN,
        resolveRemoteRef: async () => commit,
        advance: () => {
          commit = C2;
          current?.fake.control.setRemoteCommit(URL, 'main', C2, { 'README.md': 'kit v2\n' });
          return C2;
        },
      };
    },
  },
  'e2b (mocked SDK client)',
);
