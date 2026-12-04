// Mechanical schema-freeze gate for `SandboxProvider` (§VII roster,
// `sandbox-provider-method-count`; plan 08-sandbox-providers S2, S3; ADR 0013).
//
// Reads the source of `sandbox-provider.ts`, extracts the top-level members of
// the `SandboxProvider` and `SandboxCapabilities` interfaces with a brace-depth
// scan (the technique of `decision-provider-method-count.test.ts`), and asserts
// the ten required methods, the six optional methods, the sixteen required
// capability fields and the one optional capability field (`egressDeny`). The same lists are mirrored in ARCHITECTURE.md's
// machine-readable `frozen_schemas.sandbox_provider` block, and this gate
// cross-checks it — so a PR that adds a method or a capability flag without
// bumping the manifest in the same commit fails on BOTH halves.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, expectTypeOf, it } from 'vitest';
import type { ProviderExecOpts, SandboxSpec } from '../sandbox-provider';

const SOURCE = join(import.meta.dirname, '..', 'sandbox-provider.ts');
const ARCHITECTURE = join(import.meta.dirname, '..', '..', '..', '..', 'ARCHITECTURE.md');

const FROZEN_METHODS = [
  'isAvailable',
  'create',
  'exec',
  'hibernate',
  'restore',
  'destroy',
  'status',
  'list',
  'readFile',
  'writeFile',
];
const OPTIONAL_METHODS = [
  'exposePort',
  'fork',
  'touch',
  'snapshot',
  'bindCredentialProxy',
  'deleteSnapshot',
];
// Added by the closeout Substantive amendment (sandbox-closeout T1, pending maintainer approval):
// the first optional field on SandboxCapabilities, appended after the sixteen required ones.
const OPTIONAL_CAPABILITY_FIELDS = ['egressDeny'];
// Companion type added by the Wave 4 Substantive amendment (plan 08 Task 4.1, pending maintainer
// approval): one header the provider's egress proxy injects outside the box. Additive only.
const PROXY_RULE_FIELDS = ['name', 'hosts', 'header', 'value'];
// Companion type added by the Wave 3 Substantive amendment (plan 08 Task 3.4, pending maintainer
// approval): the declarative Settings field a plugin provider registers. Additive only.
const SETTING_FIELD_FIELDS = ['key', 'label', 'kind', 'options', 'min', 'max', 'help'];
const SETTING_FIELD_KINDS = ['string', 'number', 'boolean', 'select', 'secret'];
const CAPABILITY_FIELDS = [
  'provider',
  'hibernate',
  'resumeIdentity',
  'snapshotTtlMs',
  'snapshot',
  'egress',
  'egressLive',
  'stdin',
  'ports',
  'fork',
  'gpu',
  'regions',
  'selfHosted',
  'maxSessionMs',
  'idleBackstop',
  'credentialProxy',
];

interface Member {
  name: string;
  kind: 'method' | 'field';
  optional: boolean;
}

/** The body of `export interface <name> { ... }`, comments stripped. */
function interfaceBody(src: string, name: string): string {
  const startIdx = src.indexOf(`export interface ${name} {`);
  if (startIdx < 0) throw new Error(`${name} interface not found`);
  const openIdx = src.indexOf('{', startIdx);
  let depth = 1;
  let i = openIdx + 1;
  let body = '';
  while (i < src.length && depth > 0) {
    const ch = src[i];
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) break;
    }
    body += ch;
    i++;
  }
  return body.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
}

/**
 * Top-level members of an interface body. String literals are skipped, `=>` is
 * not a closing bracket, and a name counts only when it is followed (after an
 * optional `?`) by `(` (a method) or `:` (a field) at depth 0 — so type words
 * such as `readonly`, `number` or `string` never count.
 */
function topLevelMembers(body: string): Member[] {
  const members: Member[] = [];
  let depth = 0;
  let cursor = 0;
  while (cursor < body.length) {
    const ch = body[cursor] ?? '';
    if (ch === "'" || ch === '"' || ch === '`') {
      const close = body.indexOf(ch, cursor + 1);
      cursor = close < 0 ? body.length : close + 1;
      continue;
    }
    if (ch === '=' && body[cursor + 1] === '>') {
      cursor += 2;
      continue;
    }
    if ('({<['.includes(ch)) {
      depth++;
      cursor++;
      continue;
    }
    if (')}>]'.includes(ch)) {
      depth--;
      cursor++;
      continue;
    }
    if (depth === 0 && /[A-Za-z_$]/.test(ch)) {
      let end = cursor;
      while (end < body.length && /[A-Za-z0-9_$]/.test(body[end] ?? '')) end++;
      const name = body.slice(cursor, end);
      let look = end;
      while (/\s/.test(body[look] ?? '')) look++;
      let optional = false;
      if (body[look] === '?') {
        optional = true;
        look++;
        while (/\s/.test(body[look] ?? '')) look++;
      }
      if (body[look] === '(') members.push({ name, kind: 'method', optional });
      else if (body[look] === ':') members.push({ name, kind: 'field', optional });
      cursor = end;
      continue;
    }
    cursor++;
  }
  return members;
}

/** The `sandbox_provider:` entry from ARCHITECTURE.md's `frozen_schemas:` block. */
function readArchitectureManifest(md: string) {
  const entryIdx = md.indexOf('\n  sandbox_provider:');
  if (entryIdx < 0) throw new Error('frozen_schemas.sandbox_provider not found in ARCHITECTURE.md');
  const end = md.indexOf('\n\n', entryIdx + 1);
  const block = md.slice(entryIdx, end < 0 ? undefined : end);
  const list = (key: string): string[] => {
    const raw = new RegExp(`${key}:\\s*\\[([^\\]]*)\\]`).exec(block)?.[1];
    if (raw === undefined) throw new Error(`sandbox_provider entry is missing ${key}`);
    return raw
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
  };
  const count = /frozen_method_count:\s*(\d+)/.exec(block)?.[1];
  if (count === undefined) throw new Error('sandbox_provider entry is missing frozen_method_count');
  return {
    count: Number(count),
    methods: list('frozen_methods'),
    optional: list('optional_methods'),
    capabilities: list('frozen_capability_fields'),
    optionalCapabilities: list('optional_capability_fields'),
    settingFields: list('setting_field_fields'),
    settingKinds: list('setting_field_kinds'),
    proxyRuleFields: list('credential_proxy_rule_fields'),
  };
}

describe('SandboxProvider method-count gate', () => {
  const src = readFileSync(SOURCE, 'utf-8');
  const provider = topLevelMembers(interfaceBody(src, 'SandboxProvider'));
  const methods = provider.filter((m) => m.kind === 'method');

  it('exposes exactly the ten required methods', () => {
    expect(methods.filter((m) => !m.optional).map((m) => m.name)).toEqual(FROZEN_METHODS);
  });

  it('exposes exactly the six optional methods', () => {
    expect(methods.filter((m) => m.optional).map((m) => m.name)).toEqual(OPTIONAL_METHODS);
  });

  it('has one field, the readonly capabilities', () => {
    expect(provider.filter((m) => m.kind === 'field').map((m) => m.name)).toEqual(['capabilities']);
  });

  it('SandboxCapabilities has the sixteen required fields in order, then one optional (egressDeny)', () => {
    const caps = topLevelMembers(interfaceBody(src, 'SandboxCapabilities'));
    expect(caps.every((m) => m.kind === 'field')).toBe(true);
    expect(caps.filter((m) => !m.optional).map((m) => m.name)).toEqual(CAPABILITY_FIELDS);
    expect(caps.filter((m) => m.optional).map((m) => m.name)).toEqual(OPTIONAL_CAPABILITY_FIELDS);
    expect(caps.at(-1)?.name).toBe('egressDeny');
  });

  it('matches the ARCHITECTURE.md §VII frozen_schemas manifest', () => {
    const manifest = readArchitectureManifest(readFileSync(ARCHITECTURE, 'utf-8'));
    expect(manifest.methods).toEqual(FROZEN_METHODS);
    expect(manifest.count).toBe(FROZEN_METHODS.length);
    expect(manifest.optional).toEqual(OPTIONAL_METHODS);
    expect(manifest.capabilities).toEqual(CAPABILITY_FIELDS);
    expect(manifest.optionalCapabilities).toEqual(OPTIONAL_CAPABILITY_FIELDS);
    expect(manifest.settingFields).toEqual(SETTING_FIELD_FIELDS);
    expect(manifest.settingKinds).toEqual(SETTING_FIELD_KINDS);
    expect(manifest.proxyRuleFields).toEqual(PROXY_RULE_FIELDS);
  });

  it('CredentialProxyRule has exactly the four required fields (plan 08 Task 4.1)', () => {
    const fields = topLevelMembers(interfaceBody(src, 'CredentialProxyRule'));
    expect(fields.map((m) => m.name)).toEqual(PROXY_RULE_FIELDS);
    expect(fields.every((m) => m.kind === 'field' && !m.optional)).toBe(true);
  });

  it('SandboxProviderSettingField has the seven declared fields; only key, label, kind required', () => {
    const fields = topLevelMembers(interfaceBody(src, 'SandboxProviderSettingField'));
    expect(fields.map((m) => m.name)).toEqual(SETTING_FIELD_FIELDS);
    expect(fields.filter((m) => !m.optional).map((m) => m.name)).toEqual(['key', 'label', 'kind']);
    const body = interfaceBody(src, 'SandboxProviderSettingField');
    const kinds = [...(/kind:([^;]*);/.exec(body)?.[1] ?? '').matchAll(/'([a-z]+)'/g)].map(
      (m) => m[1],
    );
    expect(kinds).toEqual(SETTING_FIELD_KINDS);
  });

  it('the registry takes registration options as an optional third argument (additive)', () => {
    const reg = interfaceBody(src, 'SandboxProviderRegistry');
    expect(reg).toMatch(/registration\?: SandboxProviderRegistration/);
    expect(
      topLevelMembers(reg)
        .filter((m) => !m.optional)
        .map((m) => m.name),
    ).toEqual(['register', 'unregister', 'get', 'list']);
  });
});

describe('SandboxSpec carries no secret (plan 07 D8 type-level enforcer)', () => {
  it('has no env, envs, envVars or secrets key', () => {
    expectTypeOf<SandboxSpec>().not.toHaveProperty('env');
    expectTypeOf<SandboxSpec>().not.toHaveProperty('envs');
    expectTypeOf<SandboxSpec>().not.toHaveProperty('envVars');
    expectTypeOf<SandboxSpec>().not.toHaveProperty('secrets');
  });

  it('archiveAfterMs is an optional number (closeout amendment)', () => {
    expectTypeOf<SandboxSpec['archiveAfterMs']>().toEqualTypeOf<number | undefined>();
  });

  it('per-call env lives on ProviderExecOpts instead', () => {
    expectTypeOf<ProviderExecOpts>().toHaveProperty('env');
  });
});
