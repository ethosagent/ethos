// The shared contract kit, unchanged, over the AgentCore provider and a mocked SDK client
// (plan 08 S6, Task 2.4). Twice: the default provider (`hibernate: 'none'`, so the hibernate cases
// skip and `hibernate-none-reports-lost` runs) with a seed fixture whose provider has no snapshot,
// which runs `seed-no-snapshot-always-clones`; and the `workspaceMount` provider (`hibernate:
// 'filesystem'`, `resumeIdentity: 'new'`), which runs the hibernate and identity cases.
import { runSandboxProviderConformance } from '@ethosagent/execution-sandbox/conformance';
import { createAgentCoreSandboxProvider } from '../index';
import { goodSecrets, MOUNT, silentLogger } from './helpers';
import { createMockAgentCore, type MockAgentCore } from './mock-agentcore';

const URL = 'https://git.example/kit.git';
const TOKEN = 'ghp_conformance_token_agentcore';
const C1 = '1'.repeat(40);
const C2 = '2'.repeat(40);

let current: MockAgentCore | undefined;

const makeProvider = (config: Record<string, string>) => () => {
  current = createMockAgentCore({
    mount: config.workspaceMount !== undefined,
    gitRemotes: {
      [URL]: { branches: { main: C1 }, files: { 'README.md': 'kit\n' }, token: TOKEN },
    },
  });
  return createAgentCoreSandboxProvider(
    { config: { region: 'us-east-1', ...config }, secrets: goodSecrets(), logger: silentLogger },
    { client: current.factory },
  );
};

const seed = () => {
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
};

runSandboxProviderConformance(
  makeProvider({}),
  { live: false, seed },
  'agentcore (mocked SDK client)',
);
runSandboxProviderConformance(
  makeProvider({ workspaceMount: MOUNT }),
  { live: false, seed },
  'agentcore with workspaceMount (mocked SDK client)',
);
