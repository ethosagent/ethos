// Plan 08 Wave 2 — the generic field kinds of `SANDBOX_PROVIDER_FIELDS` (text, enum, integer,
// number, boolean) and the Modal, Daytona, Vercel, AgentCore and Fly Machines rows: each parses,
// each kind refuses what it should, and every credential field is vaulted and plaintext-guarded.

import { describe, expect, it } from 'vitest';
import {
  configParseNotices,
  parseConfigYaml,
  SANDBOX_PROVIDER_FIELDS,
  type SandboxProviderField,
  sandboxProviderFieldError,
  secretRefForConfigKey,
  validateNoPlaintextSecrets,
} from '../index';

const base = ['provider: ollama', 'model: llama3.2', 'apiKey: sk', 'personality: p'];
const parse = (...lines: string[]) => {
  const cfg = parseConfigYaml([...base, ...lines].join('\n'));
  return { cfg, ...configParseNotices(cfg) };
};
const ref = (path: string) => ['${', 'secrets:', path, '}'].join('');

describe('sandboxProviderFieldError (generic kinds)', () => {
  const k = (spec: SandboxProviderField, v: string) => sandboxProviderFieldError(spec, v);
  it('enum takes only its options', () => {
    const spec: SandboxProviderField = { kind: 'enum', options: ['a', 'b'] };
    expect(k(spec, 'a')).toBeNull();
    expect(k(spec, 'c')).toMatch(/one of 'a' or 'b'/);
  });
  it('integer is whole and in range', () => {
    const spec: SandboxProviderField = { kind: 'integer', min: 1, max: 500 };
    expect(k(spec, '5')).toBeNull();
    expect(k(spec, '500')).toBeNull();
    for (const bad of ['0', '501', '2.5', 'x', '']) expect(k(spec, bad), bad).not.toBeNull();
  });
  it('number is finite and in range', () => {
    const spec: SandboxProviderField = { kind: 'number', min: 1, max: 8760 };
    expect(k(spec, '1.5')).toBeNull();
    for (const bad of ['0.5', '9000', 'NaN', 'Infinity', ''])
      expect(k(spec, bad), bad).not.toBeNull();
  });
  it('boolean is exactly true or false', () => {
    const spec: SandboxProviderField = { kind: 'boolean' };
    expect(k(spec, 'true')).toBeNull();
    expect(k(spec, 'false')).toBeNull();
    expect(k(spec, 'yes')).toMatch(/true or false/);
  });
  it('runs validate after the kind check', () => {
    const spec: SandboxProviderField = {
      kind: 'text',
      validate: (v) => (v === 'ok' ? null : 'no'),
    };
    expect(k(spec, 'ok')).toBeNull();
    expect(k(spec, 'nope')).toBe('no');
  });
  it('every enum default is one of its options, every numeric default in range', () => {
    for (const [p, fields] of Object.entries(SANDBOX_PROVIDER_FIELDS)) {
      for (const [f, spec] of Object.entries(fields)) {
        if (spec.default !== undefined) expect(k(spec, spec.default), `${p}.${f}`).toBeNull();
      }
    }
  });
});

describe('Wave 2 provider rows', () => {
  it.each([
    ['modal', 'app', 'ethos-sandbox'],
    ['modal', 'environment', 'main'],
    ['modal', 'template', 'python:3.12-slim'],
    ['modal', 'snapshotTtlHours', '48'],
    ['modal', 'snapshotOnExecEnd', 'true'],
    ['modal', 'snapshotOnExecEnd', 'false'],
    ['modal', 'gpu', 'A100:2'],
    ['daytona', 'target', 'eu'],
    ['daytona', 'hibernate', 'memory'],
    ['vercel', 'teamId', 'team_abc'],
    ['vercel', 'projectId', 'prj_abc'],
    ['vercel', 'plan', 'pro'],
    ['vercel', 'image', 'node24'],
    ['agentcore', 'region', 'us-west-2'],
    ['agentcore', 'codeInterpreterId', 'aws.codeinterpreter.v1'],
    ['agentcore', 'networkMode', 'PUBLIC'],
    ['agentcore', 'workspaceMount', 'efs|arn:aws:efs:fs|arn:aws:efs:ap|/workspace'],
    ['agentcore', 'acceptUnfilteredEgress', 'true'],
    ['fly-machines', 'app', 'my-sandboxes'],
    ['fly-machines', 'region', 'iad'],
    ['fly-machines', 'volumeSizeGb', '10'],
    ['fly-machines', 'image', 'docker.io/library/ubuntu:24.04'],
    ['fly-machines', 'acceptUnfilteredEgress', 'false'],
  ])('parses providers.%s.%s', (provider, field, value) => {
    const { cfg, errors, warnings } = parse(
      `execution.sandbox.providers.${provider}.${field}: ${value}`,
    );
    expect(errors).toEqual([]);
    expect(warnings).toEqual([]);
    expect(cfg.executionSandbox?.providers?.[provider]?.[field]).toBe(value);
  });

  it.each([
    'execution.sandbox.providers.modal.gpu: A100:0',
    'execution.sandbox.providers.modal.snapshotTtlHours: 0',
    'execution.sandbox.providers.modal.snapshotOnExecEnd: banana',
    'execution.sandbox.providers.daytona.target: ap',
    'execution.sandbox.providers.vercel.plan: enterprise',
    'execution.sandbox.providers.agentcore.networkMode: sandbox',
    'execution.sandbox.providers.agentcore.workspaceMount: efs|arn:a|arn:b|/data',
    'execution.sandbox.providers.agentcore.acceptUnfilteredEgress: yes',
    'execution.sandbox.providers.fly-machines.volumeSizeGb: 501',
    'execution.sandbox.providers.fly-machines.app: Upper_Case',
  ])('drops %s with a warning naming the key', (line) => {
    const { cfg, errors, warnings } = parse(line);
    expect(errors).toEqual([]);
    expect(cfg.executionSandbox).toBeUndefined();
    expect(warnings).toEqual([expect.stringContaining(line.split(': ')[0] ?? '')]);
  });

  it('acceptUnfilteredEgress exists only where egress cannot always be enforced', () => {
    const owners = Object.entries(SANDBOX_PROVIDER_FIELDS)
      .filter(([, f]) => 'acceptUnfilteredEgress' in f)
      .map(([p]) => p);
    expect(owners.sort()).toEqual(['agentcore', 'fly-machines']);
  });

  it('every secret field is vaulted under execution/<provider>/ and refused as plaintext', () => {
    for (const [provider, fields] of Object.entries(SANDBOX_PROVIDER_FIELDS)) {
      for (const [field, spec] of Object.entries(fields)) {
        if (!spec.secret) continue;
        const key = `execution.sandbox.providers.${provider}.${field}`;
        const vault = secretRefForConfigKey(key);
        expect(vault, key).toMatch(new RegExp(`^execution/${provider}/[a-z_]+$`));
        expect(
          () =>
            validateNoPlaintextSecrets({
              executionSandbox: { providers: { [provider]: { [field]: 'plain' } } },
            }),
          key,
        ).toThrow(/plaintext secret/);
        expect(() =>
          validateNoPlaintextSecrets({
            executionSandbox: { providers: { [provider]: { [field]: ref(vault ?? '') } } },
          }),
        ).not.toThrow();
      }
    }
  });

  it('names the vault refs the adapters read', () => {
    const r = (p: string, f: string) =>
      secretRefForConfigKey(`execution.sandbox.providers.${p}.${f}`);
    expect(r('modal', 'tokenId')).toBe('execution/modal/token_id');
    expect(r('modal', 'tokenSecret')).toBe('execution/modal/token_secret');
    expect(r('daytona', 'apiKey')).toBe('execution/daytona/api_key');
    expect(r('vercel', 'token')).toBe('execution/vercel/token');
    expect(r('agentcore', 'accessKeyId')).toBe('execution/agentcore/access_key_id');
    expect(r('agentcore', 'secretAccessKey')).toBe('execution/agentcore/secret_access_key');
    expect(r('agentcore', 'sessionToken')).toBe('execution/agentcore/session_token');
    expect(r('fly-machines', 'apiToken')).toBe('execution/fly-machines/api_token');
  });
});
