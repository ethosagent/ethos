// The live AgentCore suite (plan 08 Task 2.4): the contract kit with `live: true` (egress cases
// included) against a real Code Interpreter. Opt-in only: skipped unless ETHOS_LIVE_SANDBOX=agentcore
// and the ETHOS_LIVE_AGENTCORE_* variables below are set, and never matched by the root vitest glob
// (`*.test.ts`). Costs real money. Reads host env here (a test), never in the adapter.
//
//   ETHOS_LIVE_AGENTCORE_REGION, _ACCESS_KEY_ID, _SECRET_ACCESS_KEY  (required)
//   ETHOS_LIVE_AGENTCORE_SESSION_TOKEN                               (optional)
//   ETHOS_LIVE_AGENTCORE_INTERPRETER_ID   default aws.codeinterpreter.v1
//   ETHOS_LIVE_AGENTCORE_NETWORK_MODE     default SANDBOX
//   ETHOS_LIVE_AGENTCORE_MOUNT            optional workspaceMount value (runs the hibernate cases)
import { runSandboxProviderConformance } from '@ethosagent/execution-sandbox/conformance';
import { collectExec } from '@ethosagent/execution-sandbox/testing';
import { describe, expect, it } from 'vitest';
import {
  AGENTCORE_ACCESS_KEY_ID_REF,
  AGENTCORE_SECRET_ACCESS_KEY_REF,
  AGENTCORE_SESSION_TOKEN_REF,
  createAgentCoreSandboxProvider,
} from '../index';
import { memorySecrets, silentLogger, specOf } from './helpers';

const env = process.env;
const region = env.ETHOS_LIVE_AGENTCORE_REGION ?? '';
const keyId = env.ETHOS_LIVE_AGENTCORE_ACCESS_KEY_ID ?? '';
const secret = env.ETHOS_LIVE_AGENTCORE_SECRET_ACCESS_KEY ?? '';
const enabled =
  env.ETHOS_LIVE_SANDBOX === 'agentcore' && region !== '' && keyId !== '' && secret !== '';

const makeProvider = () =>
  createAgentCoreSandboxProvider({
    config: {
      region,
      ...(env.ETHOS_LIVE_AGENTCORE_INTERPRETER_ID
        ? { codeInterpreterId: env.ETHOS_LIVE_AGENTCORE_INTERPRETER_ID }
        : {}),
      ...(env.ETHOS_LIVE_AGENTCORE_NETWORK_MODE
        ? { networkMode: env.ETHOS_LIVE_AGENTCORE_NETWORK_MODE }
        : {}),
      ...(env.ETHOS_LIVE_AGENTCORE_MOUNT ? { workspaceMount: env.ETHOS_LIVE_AGENTCORE_MOUNT } : {}),
    },
    secrets: memorySecrets({
      [AGENTCORE_ACCESS_KEY_ID_REF]: keyId,
      [AGENTCORE_SECRET_ACCESS_KEY_REF]: secret,
      ...(env.ETHOS_LIVE_AGENTCORE_SESSION_TOKEN
        ? { [AGENTCORE_SESSION_TOKEN_REF]: env.ETHOS_LIVE_AGENTCORE_SESSION_TOKEN }
        : {}),
    }),
    logger: silentLogger,
  });

if (enabled) {
  runSandboxProviderConformance(
    makeProvider,
    {
      live: true,
      spec: { template: 'default' },
      egressProbe: {
        blockedUrl: 'https://example.com',
        allowedHost: 'github.com',
        allowedUrl: 'https://github.com',
      },
    },
    'agentcore live',
  );

  // The Step 1 unknowns the d.ts cannot answer: does the shell exist, do exit codes and stderr
  // arrive, do files round-trip, does stopping twice fail, what does the session list name.
  describe('agentcore live probes', () => {
    it('bash exists, exit codes and stderr arrive, files round-trip, a double stop is tolerated', async () => {
      const provider = makeProvider();
      const h = await provider.create(
        specOf({ tags: { 'ethos.deployment': `live-${Date.now()}`, 'ethos.workspace': 'probe' } }),
      );
      try {
        const out = await collectExec(
          provider.exec(h, 'echo out; echo err >&2; exit 3', { env: { A: "it's" } }),
        );
        expect(out.code).toBe(3);
        expect(out.stdout).toContain('out');
        expect(out.stderr).toContain('err');
        await provider.writeFile(h, '/workspace/live/a.txt', new TextEncoder().encode('hi'));
        expect(new TextDecoder().decode(await provider.readFile(h, '/workspace/live/a.txt'))).toBe(
          'hi',
        );
        expect(await provider.status(h)).toBe('running');
      } finally {
        await provider.destroy(h);
        await provider.destroy(h);
      }
      expect(await provider.status(h)).toBe('gone');
    });
  });
} else {
  describe.skip('agentcore live (set ETHOS_LIVE_SANDBOX=agentcore and the ETHOS_LIVE_AGENTCORE_* keys)', () => {
    it('skipped', () => undefined);
  });
}
