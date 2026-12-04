// The shared contract kit, unchanged, over the Modal provider and a mocked SDK client
// (plan 08 S6, Task 2.1). Every non-live case runs; the live egress cases skip by design
// (`live: false`). A seed fixture (a fake git remote behind the mock) runs the seed cases,
// including the no-credential one.
import { runSandboxProviderConformance } from '@ethosagent/execution-sandbox/conformance';
import { createModalSandboxProvider } from '../index';
import { bothTokens, memorySecrets, silentLogger } from './helpers';
import { createMockModal, type MockModal } from './mock-modal';

const URL = 'https://git.example/kit.git';
const TOKEN = 'ghp_conformance_token_modal';
const C1 = '1'.repeat(40);
const C2 = '2'.repeat(40);

let current: MockModal | undefined;

const makeProvider = () => {
  current = createMockModal({
    gitRemotes: {
      [URL]: { branches: { main: C1 }, files: { 'README.md': 'kit\n' }, token: TOKEN },
    },
  });
  return createModalSandboxProvider(
    { config: {}, secrets: memorySecrets(bothTokens()), logger: silentLogger },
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
  'modal (mocked SDK client)',
);
