// The shared contract kit, unchanged, over the Fly Machines provider and a mocked REST client
// (plan 08 S6, Task 2.5). Every non-live case runs; the live egress cases skip by design
// (`live: false`), and so does every case the capabilities rule out (egress is `none`,
// `snapshot` is false so seeding always clones).
import { runSandboxProviderConformance } from '@ethosagent/execution-sandbox/conformance';
import { createFlyMachinesSandboxProvider, FLY_API_TOKEN_REF } from '../index';
import { memorySecrets, silentLogger, TOKEN } from './helpers';
import { createMockFly, type MockFly } from './mock-fly';

const URL = 'https://git.example/kit.git';
const GIT_TOKEN = 'ghp_conformance_token_fly';
const C1 = '1'.repeat(40);
const C2 = '2'.repeat(40);

let current: MockFly | undefined;

const makeProvider = () => {
  current = createMockFly({
    gitRemotes: {
      [URL]: { branches: { main: C1 }, files: { 'README.md': 'kit\n' }, token: GIT_TOKEN },
    },
  });
  return createFlyMachinesSandboxProvider(
    {
      config: { app: 'ethos-sandboxes', acceptUnfilteredEgress: 'true' },
      secrets: memorySecrets({ [FLY_API_TOKEN_REF]: TOKEN }),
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
  'fly-machines (mocked REST client)',
);
