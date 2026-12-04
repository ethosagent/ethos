// The shared contract kit, unchanged, over the Daytona provider and a mocked SDK client (plan 08
// S6, Task 2.2): once as a container-style box (filesystem hibernate, the default) and once with
// `providers.daytona.hibernate: memory` over a linux-vm mock. Every non-live case runs; the live
// egress cases skip by design (`live: false`). A seed fixture (a fake git remote behind the mock)
// runs the seed cases, including the no-credential one.
import { runSandboxProviderConformance } from '@ethosagent/execution-sandbox/conformance';
import { createDaytonaSandboxProvider, DAYTONA_API_KEY_REF } from '../index';
import { KEY, memorySecrets, silentLogger } from './helpers';
import { createMockDaytona, type MockDaytona } from './mock-daytona';

const URL = 'https://git.example/kit.git';
const TOKEN = 'ghp_conformance_token_daytona';
const C1 = '1'.repeat(40);
const C2 = '2'.repeat(40);

let current: MockDaytona | undefined;

const providerFor = (config: Record<string, string>) => () => {
  current = createMockDaytona({
    memory: config.hibernate === 'memory',
    gitRemotes: {
      [URL]: { branches: { main: C1 }, files: { 'README.md': 'kit\n' }, token: TOKEN },
    },
  });
  return createDaytonaSandboxProvider(
    { config, secrets: memorySecrets({ [DAYTONA_API_KEY_REF]: KEY }), logger: silentLogger },
    { client: current.factory },
  );
};

const options = {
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
};

runSandboxProviderConformance(providerFor({}), options, 'daytona (mocked SDK client, stop)');
runSandboxProviderConformance(
  providerFor({ hibernate: 'memory' }),
  options,
  'daytona (mocked SDK client, pause)',
);
