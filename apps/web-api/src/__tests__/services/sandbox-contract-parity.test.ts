// web-contracts cannot import @ethosagent/config (it is published with @ethosagent/types as its
// only workspace dependency), so it mirrors the sandbox bounds and the env-name grammar. This
// pins the mirror to the originals, so the RPC, the web pane and the config parser agree.
import {
  SANDBOX_BOUNDS,
  SANDBOX_ENV_NAME,
  SANDBOX_MAX_COST_USD,
  SANDBOX_PROVIDER_FIELDS,
  SANDBOX_SEED_DEPTH,
  SANDBOX_WORKLOADS,
  sandboxDomainError,
} from '@ethosagent/config';
import {
  SandboxBounds,
  SandboxDomainRegex,
  SandboxEnvNameRegex,
  SandboxMaxCostUsd,
  SandboxProviderFields,
  SandboxSeedDepth,
  SandboxWorkloadKinds,
} from '@ethosagent/web-contracts';
import { describe, expect, it } from 'vitest';
import { readExecutionSandbox } from '../../services/config/sandbox';

describe('web-contracts sandbox mirrors', () => {
  it('match @ethosagent/config', () => {
    expect(SandboxBounds).toEqual(SANDBOX_BOUNDS);
    expect(SandboxEnvNameRegex.source).toBe(SANDBOX_ENV_NAME.source);
    expect(SandboxMaxCostUsd).toBe(SANDBOX_MAX_COST_USD);
    expect(SandboxSeedDepth).toEqual(SANDBOX_SEED_DEPTH);
    expect([...SandboxWorkloadKinds]).toEqual([...SANDBOX_WORKLOADS]);
  });
});

describe('the per-provider field table (providers parity, web-api side)', () => {
  it('the web-contracts mirror lists the same providers, fields, kinds and secret flags', () => {
    const strip = (t: typeof SANDBOX_PROVIDER_FIELDS) =>
      Object.fromEntries(
        Object.entries(t).map(([name, fields]) => [
          name,
          Object.fromEntries(
            Object.entries(fields).map(([f, spec]) => [
              f,
              { kind: spec.kind, ...(spec.secret ? { secret: true } : {}) },
            ]),
          ),
        ]),
      );
    expect(SandboxProviderFields).toEqual(strip(SANDBOX_PROVIDER_FIELDS));
  });

  it('every non-secret host/template field has a validator; the host mirror agrees', () => {
    for (const fields of Object.values(SANDBOX_PROVIDER_FIELDS)) {
      for (const spec of Object.values(fields)) {
        if (!spec.secret) expect(spec.validate).toBeTypeOf('function');
      }
    }
    for (const host of ['e2b.app', 'e2b.eu.example', '*.e2b.app', 'https://e2b.app', 'a b']) {
      expect(SandboxDomainRegex.test(host), host).toBe(sandboxDomainError(host) === null);
    }
  });

  it('config.get reads every field: secrets as a preview only, the rest raw', async () => {
    const p: Record<string, string> = {};
    for (const [name, fields] of Object.entries(SANDBOX_PROVIDER_FIELDS)) {
      for (const [field, spec] of Object.entries(fields)) {
        p[`execution.sandbox.providers.${name}.${field}`] = spec.secret
          ? 'raw-secret'
          : 'x.example';
      }
    }
    const got = await readExecutionSandbox(p, async (v) => (v ? 'preview' : null));
    for (const [name, fields] of Object.entries(SANDBOX_PROVIDER_FIELDS)) {
      for (const [field, spec] of Object.entries(fields)) {
        if (spec.secret) {
          expect(got.providerPreviews[name]?.[field], `${name}.${field}`).toBe('preview');
          expect(got.providers[name]).not.toHaveProperty(field);
        } else {
          expect(got.providers[name]?.[field], `${name}.${field}`).toBe('x.example');
        }
      }
    }
    expect(JSON.stringify(got)).not.toContain('raw-secret');
  });
});
