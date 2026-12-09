import type { ExecutableCheck, SecretRefString, VerifierSpec } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { classifyTier, missionPrivateNetworkRefusal, T2_TRIGGERS } from '../tier';

const ref = (name: string): SecretRefString => `\${secrets:${name}}`;
const spec = (...checks: ExecutableCheck[]): VerifierSpec => ({
  version: 1,
  checks,
  rubric: [],
  threshold: 0.8,
});
const file: ExecutableCheck = { id: 'f', description: 'd', kind: 'file', path: 'a', exists: true };
const cmd = (
  over: Partial<Extract<ExecutableCheck, { kind: 'command' }>> = {},
): ExecutableCheck => ({
  id: 'c',
  description: 'd',
  kind: 'command',
  run: 'true',
  ...over,
});
const http = (over: Partial<Extract<ExecutableCheck, { kind: 'http' }>> = {}): ExecutableCheck => ({
  id: 'h',
  description: 'd',
  kind: 'http',
  method: 'GET',
  url: 'https://example.com',
  expectStatus: 200,
  ...over,
});

describe('classifyTier', () => {
  it('file-exists is T0; empty and rubric-only specs are T0', () => {
    expect(classifyTier(spec(file))).toBe('T0');
    expect(classifyTier(spec())).toBe('T0');
  });

  it('test, and command with network none, are T0; timeout 300 is still T0', () => {
    const t: ExecutableCheck = {
      id: 't',
      description: 'd',
      kind: 'test',
      run: 'x',
      lockFiles: ['a'],
      report: 'junit',
    };
    expect(classifyTier(spec(t, cmd({ network: 'none', timeoutSec: 300 })))).toBe('T0');
  });

  it('command with egress is T1', () => {
    expect(classifyTier(spec(cmd({ network: 'egress' })))).toBe('T1');
  });

  it('public http is T1', () => {
    expect(classifyTier(spec(http()))).toBe('T1');
  });

  it('any secret is T2: env, http header, sql dsn', () => {
    expect(classifyTier(spec(cmd({ env: { TOKEN: ref('TOKEN') } })))).toBe('T2');
    expect(classifyTier(spec(http({ headers: { Authorization: ref('API') } })))).toBe('T2');
    expect(
      classifyTier(
        spec({
          id: 's',
          description: 'd',
          kind: 'sql',
          driver: 'sqlite',
          dsn: ref('DSN'),
          query: 'SELECT 1',
          expect: { op: 'equals', value: '1' },
        }),
      ),
    ).toBe('T2');
  });

  it('a literal http header is not a secret', () => {
    expect(classifyTier(spec(http({ headers: { Accept: 'application/json' } })))).toBe('T1');
  });

  it('http allowPrivateNetwork is T2', () => {
    expect(classifyTier(spec(http({ allowPrivateNetwork: true })))).toBe('T2');
  });

  it('timeout 301 is T2, on any kind', () => {
    expect(classifyTier(spec({ ...file, timeoutSec: 301 }))).toBe('T2');
  });

  it('tier is the max over checks', () => {
    expect(classifyTier(spec(file, cmd({ network: 'egress' }), file))).toBe('T1');
    expect(classifyTier(spec(http(), file, { ...file, id: 'g', timeoutSec: 600 }))).toBe('T2');
  });
});

describe('missionPrivateNetworkRefusal', () => {
  it('names mission_private_network_use_grant for a spec with an allowPrivateNetwork check, else null', () => {
    expect(missionPrivateNetworkRefusal(spec(http({ allowPrivateNetwork: true })))).toMatch(
      /^mission_private_network_use_grant: .*grant\.network\.allow/,
    );
    expect(missionPrivateNetworkRefusal(spec(http({ allowPrivateNetwork: false })))).toBeNull();
    expect(missionPrivateNetworkRefusal(spec(http(), file))).toBeNull();
  });
});

describe('T2_TRIGGERS', () => {
  it('lists exactly the four things classifyTier escalates to T2, timeout bound included', () => {
    expect(T2_TRIGGERS).toHaveLength(4);
    const joined = T2_TRIGGERS.join('\n');
    expect(joined).toMatch(/secret/i);
    expect(joined).toMatch(/SQL/);
    expect(joined).toMatch(/private network/i);
    expect(joined).toContain('300');
    // each one really is T2, and the bound is exclusive
    expect(classifyTier(spec(cmd({ timeoutSec: 301 })))).toBe('T2');
    expect(classifyTier(spec(cmd({ timeoutSec: 300 })))).toBe('T0');
    expect(classifyTier(spec(http({ allowPrivateNetwork: true })))).toBe('T2');
  });
});
