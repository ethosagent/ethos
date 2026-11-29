// The Ethos sandbox provider contract kit, run against `sandbox-example/local` over the local
// fake server. A plugin author runs exactly this: `@ethosagent/execution-sandbox/conformance`
// needs no Ethos host. `live: false` skips the cases that need a real network.

import { runSandboxProviderConformance } from '@ethosagent/execution-sandbox/conformance';
import { afterAll, beforeAll } from 'vitest';
import { type LocalSandboxServer, startLocalSandboxServer } from '../local-server';
import { createLocalSandboxProvider } from '../provider';

let server: LocalSandboxServer | undefined;
beforeAll(async () => {
  server = await startLocalSandboxServer({ token: 'kit-token' });
});
afterAll(async () => {
  await server?.close();
});

runSandboxProviderConformance(
  () => createLocalSandboxProvider({ endpoint: server?.url ?? '', token: 'kit-token' }),
  { live: false },
  'sandbox-example/local conformance',
);
