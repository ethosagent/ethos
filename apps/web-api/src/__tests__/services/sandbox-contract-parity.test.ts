// web-contracts cannot import @ethosagent/config (it is published with @ethosagent/types as its
// only workspace dependency), so it mirrors the sandbox bounds and the env-name grammar. This
// pins the mirror to the originals, so the RPC, the web pane and the config parser agree.
import {
  SANDBOX_ACTIVITY_BUFFER_LINES,
  SANDBOX_BOUNDS,
  SANDBOX_ENV_NAME,
  SANDBOX_MAX_COST_USD,
  SANDBOX_PROVIDER_FIELDS,
  SANDBOX_SEED_DEPTH,
  SANDBOX_WORKLOADS,
  type SandboxProviderField,
  sandboxDomainError,
  sandboxProviderFieldError,
} from '@ethosagent/config';
import {
  SandboxActivityBufferLines,
  SandboxActivityEventSchema,
  SandboxActivityKinds,
  SandboxBounds,
  SandboxDomainRegex,
  SandboxEnvNameRegex,
  SandboxMaxCostUsd,
  SandboxProviderFields,
  SandboxSeedDepth,
  SandboxWorkloadKinds,
  sandboxProviderFieldValueError,
} from '@ethosagent/web-contracts';
import { SANDBOX_ACTIVITY_KINDS, type SandboxActivityEvent } from '@ethosagent/wiring';
import { describe, expect, it } from 'vitest';
import { readExecutionSandbox } from '../../services/config/sandbox';

/** A value each field accepts: its kind's first value, else a per-field sample, else a hostname. */
function sampleFor(key: string, spec: SandboxProviderField): string {
  const special: Record<string, string> = {
    'modal.gpu': 'T4',
    'agentcore.workspaceMount': 'efs|arn:aws:efs:fs|arn:aws:efs:ap|/workspace',
    'fly-machines.app': 'x-example',
  };
  if (spec.kind === 'enum') return spec.options?.[0] ?? '';
  if (spec.kind === 'integer' || spec.kind === 'number') return String(spec.min ?? 1);
  if (spec.kind === 'boolean') return 'true';
  return special[key] ?? 'x.example';
}

describe('web-contracts sandbox mirrors', () => {
  it('match @ethosagent/config', () => {
    expect(SandboxBounds).toEqual(SANDBOX_BOUNDS);
    expect(SandboxEnvNameRegex.source).toBe(SANDBOX_ENV_NAME.source);
    expect(SandboxMaxCostUsd).toBe(SANDBOX_MAX_COST_USD);
    expect(SandboxSeedDepth).toEqual(SANDBOX_SEED_DEPTH);
    expect(SandboxActivityBufferLines).toEqual(SANDBOX_ACTIVITY_BUFFER_LINES);
    expect([...SandboxWorkloadKinds]).toEqual([...SANDBOX_WORKLOADS]);
  });
});

describe('the activity frame mirror (plan 08 Task 1.5.4)', () => {
  it('SandboxActivityKinds equals SANDBOX_ACTIVITY_KINDS and the schema covers each kind', () => {
    expect([...SandboxActivityKinds]).toEqual([...SANDBOX_ACTIVITY_KINDS]);
    const stamp = { seq: 1, ts: 1, key: 'goal:g' };
    // One event of every kind, typed as the feed's own type: a kind or field the feed adds
    // fails to compile here or to parse below.
    const all: SandboxActivityEvent[] = [
      { kind: 'created', ...stamp },
      { kind: 'restored', mode: 'memory', ...stamp },
      { kind: 'hibernated', performed: 'filesystem', reason: 'idle', ...stamp },
      { kind: 'destroyed', reason: 'cli', ...stamp },
      { kind: 'lost', reason: 'not_found', ...stamp },
      { kind: 'seed', step: 'seed_clone', ok: true, ...stamp },
      { kind: 'exec-start', command: 'ls', workspaceKey: 'goal:g', ...stamp },
      { kind: 'exec-chunk', exec: 1, stream: 'stderr', data: 'x', ...stamp },
      { kind: 'exec-end', exec: 1, code: 0, durationMs: 3, ...stamp },
    ];
    expect(all.map((e) => e.kind)).toEqual([...SANDBOX_ACTIVITY_KINDS]);
    for (const e of all) expect(SandboxActivityEventSchema.parse(e)).toEqual(e);
  });
});

describe('the per-provider field table (providers parity, web-api side)', () => {
  it('the web-contracts mirror is the table minus its validators', () => {
    const strip = (t: typeof SANDBOX_PROVIDER_FIELDS) =>
      Object.fromEntries(
        Object.entries(t).map(([name, fields]) => [
          name,
          Object.fromEntries(
            Object.entries(fields).map(([f, { validate: _v, ...spec }]) => [f, spec]),
          ),
        ]),
      );
    expect(SandboxProviderFields).toEqual(strip(SANDBOX_PROVIDER_FIELDS));
  });

  it('every non-secret field is checked: by its kind or by its own validator', () => {
    const kindChecked = new Set(['enum', 'integer', 'number', 'boolean']);
    for (const [name, fields] of Object.entries(SANDBOX_PROVIDER_FIELDS)) {
      for (const [field, spec] of Object.entries(fields)) {
        if (spec.secret || kindChecked.has(spec.kind)) continue;
        expect(spec.validate, `${name}.${field}`).toBeTypeOf('function');
      }
    }
    for (const host of ['e2b.app', 'e2b.eu.example', '*.e2b.app', 'https://e2b.app', 'a b']) {
      expect(SandboxDomainRegex.test(host), host).toBe(sandboxDomainError(host) === null);
    }
  });

  it('the mirror kind check agrees with the config kind check', () => {
    const samples = ['', 'true', 'false', 'yes', '0', '1', '5', '2.5', '500', '501', '9000'];
    for (const [name, fields] of Object.entries(SANDBOX_PROVIDER_FIELDS)) {
      for (const [field, spec] of Object.entries(fields)) {
        if (spec.secret || spec.kind === 'host' || spec.kind === 'text' || spec.kind === 'template')
          continue;
        const mirror = SandboxProviderFields[name]?.[field];
        if (!mirror) throw new Error(`${name}.${field} missing from the mirror`);
        for (const v of [...samples, ...(spec.options ?? [])]) {
          expect(sandboxProviderFieldValueError(mirror, v) === null, `${name}.${field}=${v}`).toBe(
            sandboxProviderFieldError(spec, v) === null,
          );
        }
      }
    }
  });

  it('the mirror kind check gives the config message word for word, for every checked kind', () => {
    const samples = ['', 'true', 'false', 'yes', '0', '1', '5', '2.5', '500', '501', '9000'];
    const hosts = ['e2b.app', '*.e2b.app', 'https://e2b.app', 'a b', 'E2B.APP'];
    const seen = new Set<string>();
    for (const [name, fields] of Object.entries(SANDBOX_PROVIDER_FIELDS)) {
      for (const [field, spec] of Object.entries(fields)) {
        if (spec.secret || spec.kind === 'text' || spec.kind === 'template') continue;
        const mirror = SandboxProviderFields[name]?.[field];
        if (!mirror) throw new Error(`${name}.${field} missing from the mirror`);
        seen.add(spec.kind);
        const values = spec.kind === 'host' ? hosts : [...samples, ...(spec.options ?? [])];
        for (const v of values) {
          expect(sandboxProviderFieldValueError(mirror, v), `${name}.${field}=${v}`).toBe(
            sandboxProviderFieldError(spec, v),
          );
        }
      }
    }
    expect([...seen].sort()).toEqual(['boolean', 'enum', 'host', 'integer', 'number']);
  });

  it('config.get reads every field: secrets as a preview only, the rest raw', async () => {
    const p: Record<string, string> = {};
    for (const [name, fields] of Object.entries(SANDBOX_PROVIDER_FIELDS)) {
      for (const [field, spec] of Object.entries(fields)) {
        p[`execution.sandbox.providers.${name}.${field}`] = spec.secret
          ? 'raw-secret'
          : sampleFor(`${name}.${field}`, spec);
      }
    }
    const got = await readExecutionSandbox(p, async (v) => (v ? 'preview' : null));
    for (const [name, fields] of Object.entries(SANDBOX_PROVIDER_FIELDS)) {
      for (const [field, spec] of Object.entries(fields)) {
        if (spec.secret) {
          expect(got.providerPreviews[name]?.[field], `${name}.${field}`).toBe('preview');
          expect(got.providers[name]).not.toHaveProperty(field);
        } else {
          expect(got.providers[name]?.[field], `${name}.${field}`).toBe(
            sampleFor(`${name}.${field}`, spec),
          );
        }
      }
    }
    expect(JSON.stringify(got)).not.toContain('raw-secret');
  });
});
