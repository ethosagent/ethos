import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { contract } from '@ethosagent/web-contracts';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { SandboxHealth } from '../../features/sandboxes/components/SandboxHealth';
import { SANDBOX_SETTINGS_ENTRIES } from '../settings/lib/settings-index-sandbox';

// Plan 08 S17's enforcer for sandboxes (Task 1.5.4): anything `ethos sandbox`,
// `ethos doctor`'s sandbox section or `execution.sandbox.*` shows or does has a web
// surface. The subcommand list is read out of apps/ethos/src/commands/sandbox.ts
// (`SANDBOX_SUBCOMMANDS`), the routes out of the web-contracts router, the CLI
// fields out of the shared output schemas (the CLI prints the same documents:
// apps/ethos/src/commands/__tests__/sandbox-admin-parity.test.ts), and the config
// keys out of `config.get`'s `executionSandbox` schema. A new subcommand, field
// or key with no mapping below fails here.

const here = dirname(fileURLToPath(import.meta.url));
const web = join(here, '..', '..');
const src = (rel: string) => readFileSync(join(web, rel), 'utf8');
const cli = readFileSync(join(web, '..', '..', 'ethos', 'src', 'commands', 'sandbox.ts'), 'utf8');

function schemaOf(procedure: unknown, field: 'inputSchema' | 'outputSchema'): z.ZodType {
  const def = (procedure as { '~orpc'?: Record<string, unknown> })['~orpc'];
  const schema = def?.[field];
  if (!(schema instanceof z.ZodType)) throw new Error(`no ${field}`);
  return schema;
}

/** Top-level keys of a zod object (or of the object branch of a union that has `pick`). */
function keysOf(schema: z.ZodType, branch?: (s: z.ZodObject) => boolean): string[] {
  if (schema instanceof z.ZodObject) return Object.keys(schema.shape);
  if (schema instanceof z.ZodUnion) {
    for (const o of schema.options) {
      if (o instanceof z.ZodObject && (!branch || branch(o))) return Object.keys(o.shape);
    }
  }
  throw new Error('not an object schema');
}

const PAGE = 'pages/Sandboxes.tsx';

/** Each subcommand: the RPC route and the named control that does it in the web UI. */
const SUBCOMMANDS: Record<string, { rpc: string; file: string; control: string; note?: string }> = {
  ls: { rpc: 'list', file: PAGE, control: '<SandboxTable' },
  show: { rpc: 'get', file: PAGE, control: 'useSandbox(key)' },
  hibernate: { rpc: 'hibernate', file: PAGE, control: 'Hibernate' },
  destroy: {
    rpc: 'destroy',
    file: 'features/sandboxes/components/DestroyDialog.tsx',
    control: 'Destroy',
  },
  reap: {
    rpc: 'reapDryRun',
    file: PAGE,
    control: 'Dry-run reap',
    // Recorded exception: a real `reap` stays CLI-only. The serving process's orphan reaper
    // runs the same sweep on its own every 15 minutes (compose-sandbox.ts).
    note: 'reap --dry-run only',
  },
};

/** Surfaces that are not subcommands: the doctor section and the live activity view. */
const EXTRA = {
  doctor: { rpc: 'health', file: PAGE, control: '<SandboxHealth' },
  activity: { rpc: 'activityTail', file: PAGE, control: '<ActivityPanel' },
  inspect: { rpc: 'inspect', file: PAGE, control: '<FileBrowser' },
} as const;

/** `ls --json` row fields → the table column (or, for one, the detail view label). */
const LIST_FIELDS: Record<string, { file: string; label: string }> = {
  key: { file: 'features/sandboxes/components/SandboxTable.tsx', label: "'Key'" },
  provider: { file: 'features/sandboxes/components/SandboxTable.tsx', label: "'Provider'" },
  state: { file: 'features/sandboxes/components/SandboxTable.tsx', label: "'State'" },
  region: { file: 'features/sandboxes/components/SandboxTable.tsx', label: "'Region'" },
  activeMinutes: { file: 'features/sandboxes/components/SandboxTable.tsx', label: "'Active min'" },
  wallMinutes: { file: 'features/sandboxes/components/SandboxTable.tsx', label: "'Wall min'" },
  costUsd: { file: 'features/sandboxes/components/SandboxTable.tsx', label: "'Cost $'" },
  providerSandboxId: { file: PAGE, label: "'sandbox id'," },
};

/** `show --json` fields → the detail view label (fields shared with `ls` are listed above). */
const SHOW_FIELDS: Record<string, string> = {
  workspaceKey: '<h1', // the page title is the key
  snapshotRef: "'snapshot',",
  snapshotMode: "'snapshot',",
  snapshotExpiresAt: "'snapshot expires',",
  holder: "'holder',",
  holderHeartbeatAt: "'holder heartbeat',",
  template: "'template',",
  cpu: "'cpu',",
  memoryMb: "'memory MB',",
  createdAt: "'created',",
  lastExecAt: "'last exec',",
  secretEpoch: "'secret epoch',",
  retainUntil: "'retain until',",
  pinned: "'pinned',",
  workloadKind: "'kind',",
  lastActivityAt: "'last activity',",
  lastActivityKind: "'last activity',",
  credentialProxy: "'credential proxy',",
};

/**
 * `config.get`'s `executionSandbox` keys → the Settings row formName that edits it, or the
 * other surface that does (the per-personality provider is on the personality editor).
 */
const CONFIG_SURFACES: Record<string, string> = {
  for: 'personality editor › Execution tab (SandboxProviderSelect)',
  envPreviews: 'executionSandbox.env.<NAME>',
  proxy: 'executionSandbox.proxy.<NAME>.enabled',
  providers: 'executionSandbox.providers.<name>.<field>',
  providerPreviews: 'executionSandbox.providers.<name>.<field>',
  providerSettings: 'executionSandbox.providers.<pluginId>/<name>.<key>',
  'seed.tokenSecretPreview': 'executionSandbox.seed.tokenSecret',
};

describe('sandbox UI parity (S17)', () => {
  it('reads the subcommand list out of commands/sandbox.ts', () => {
    const m = /SANDBOX_SUBCOMMANDS = \[([^\]]+)\]/.exec(cli);
    expect(m).not.toBeNull();
    const subs = [...(m?.[1] ?? '').matchAll(/'([a-z-]+)'/g)].map((x) => x[1]);
    expect(subs.length).toBeGreaterThan(0);
    for (const sub of subs) expect(Object.keys(SUBCOMMANDS)).toContain(sub);
  });

  it('every subcommand and extra surface has an RPC route and a named UI control', () => {
    const routes = contract.sandboxes as Record<string, unknown>;
    for (const [name, s] of Object.entries({ ...SUBCOMMANDS, ...EXTRA })) {
      expect(routes[s.rpc], `${name} → sandboxes.${s.rpc}`).toBeDefined();
      expect(src(s.file), `${name} → ${s.control} in ${s.file}`).toContain(s.control);
    }
  });

  it('the live activity view is the SSE stream, mounted on the page and the goal Sandbox tab', () => {
    expect(src('sse.ts')).toContain('/sse/sandboxes/');
    expect(src('features/sandboxes/lib/useSandboxActivity.ts')).toContain(
      'subscribeToSandboxActivity',
    );
    expect(src('pages/GoalDetail.tsx')).toContain('<ActivityPanel');
    expect(src('pages/GoalDetail.tsx')).toContain('<GoalAskPanel');
  });

  it('every `ethos sandbox ls` field has a column', () => {
    const list = schemaOf(contract.sandboxes.list, 'outputSchema');
    const row = (list as z.ZodObject).shape.workspaces as z.ZodArray<z.ZodObject>;
    for (const field of Object.keys(row.element.shape)) {
      const s = LIST_FIELDS[field];
      expect(s, `ls field ${field} has no UI mapping`).toBeDefined();
      if (s) expect(src(s.file), `${field}: ${s.label}`).toContain(s.label);
    }
  });

  it('every `ethos sandbox show` field has a label on the detail view', () => {
    const get = schemaOf(contract.sandboxes.get, 'outputSchema');
    const ok = keysOf(get, (o) => 'workspace' in o.shape);
    expect(ok).toContain('workspace');
    const union = get as z.ZodUnion<[z.ZodObject, z.ZodObject]>;
    const branch = union.options.find((o) => 'workspace' in o.shape);
    const detail = branch?.shape.workspace as z.ZodObject;
    const page = src(PAGE);
    for (const field of Object.keys(detail.shape)) {
      if (field in LIST_FIELDS) continue;
      const label = SHOW_FIELDS[field];
      expect(label, `show field ${field} has no UI mapping`).toBeDefined();
      if (label) expect(page, `${field}: ${label}`).toContain(label);
    }
  });

  it('every doctor-section field renders in SandboxHealth', () => {
    const html = renderToStaticMarkup(
      createElement(SandboxHealth, {
        health: {
          live: true,
          shown: true,
          devProviderActive: true,
          providers: [
            {
              name: 'prov-x',
              registered: true,
              available: false,
              credentials: 'cred-x',
              region: 'region-x',
              metrics: {
                provider: 'prov-x',
                workspaces: 1,
                restores: 7,
                restoreP50Ms: 11,
                restoreP95Ms: 22,
                pauseRefusals: 3,
                downgrades: 4,
                seedSnapshots: 5,
              },
            },
          ],
          rowsByState: { hibernated: 9 },
          orphans: 6,
          lostGoals: 2,
        },
      }),
    );
    for (const text of [
      'prov-x',
      'unavailable',
      'cred-x',
      'region-x',
      'restores 7',
      'p50 11',
      'p95 22',
      'pauseRefusals 3',
      'downgrades 4',
      'seedSnapshots 5',
      'hibernated 9',
      'orphans: 6',
      'lost goals: 2',
      'dev provider active',
    ]) {
      expect(html, text).toContain(text);
    }
  });

  it('every execution.sandbox.* config key has a Settings row (activity.bufferLines included)', () => {
    const get = schemaOf(contract.config.get, 'outputSchema') as z.ZodObject;
    const sandbox = get.shape.executionSandbox as z.ZodObject;
    const keys: string[] = [];
    for (const [k, v] of Object.entries(sandbox.shape)) {
      if (v instanceof z.ZodObject)
        for (const sub of Object.keys(v.shape)) keys.push(`${k}.${sub}`);
      else keys.push(k);
    }
    expect(keys).toContain('activity.bufferLines');
    const forms = new Set(SANDBOX_SETTINGS_ENTRIES.map((e) => e.formName));
    for (const key of keys) {
      const other = CONFIG_SURFACES[key];
      if (other) {
        if (other.startsWith('executionSandbox.') && !other.includes('<name>')) {
          expect(forms, `${key} → ${other}`).toContain(other);
        }
        continue;
      }
      expect(forms, `execution.sandbox ${key} has no Settings row`).toContain(
        `executionSandbox.${key}`,
      );
    }
    const providerRows = [...forms].filter((f) => f?.startsWith('executionSandbox.providers.'));
    expect(providerRows.length).toBeGreaterThan(0);
  });
});
