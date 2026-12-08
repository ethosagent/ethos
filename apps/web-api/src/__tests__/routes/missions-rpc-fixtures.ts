// Shared harness of the `missions.*` RPC tests (missions-rpc*.test.ts). `useMissionsRpc()` registers
// a beforeEach/afterEach pair on the calling describe and returns the helpers; `dataDir`, `app`,
// `cookie` and the two stores are getters because they are rebuilt for every test.

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SQLiteSessionStore, SqliteApiKeyStore } from '@ethosagent/session-sqlite';
import { FsStorage } from '@ethosagent/storage-fs';
import type { PersonalityConfig } from '@ethosagent/types';
import { createStandaloneMissions, type MissionsRuntime } from '@ethosagent/wiring';
import { afterEach, beforeEach, expect } from 'vitest';
import { z } from 'zod';
import { createWebApi, WebTokenRepository } from '../../index';
import {
  makeStubAgentLoop,
  makeStubMemoryBundle,
  makeStubPersonalityRegistry,
} from '../test-helpers';

export const SAME = { origin: 'http://localhost:3000', host: 'localhost:3000' };
const DAY = 86_400_000;

export const charterYaml = (over: { id?: string; mode?: string } = {}): string => `id: ${
  over.id ?? 'm1'
}
title: Grow signups
personality: pm
outcome: more signups
level: 0
mode: ${over.mode ?? 'standard'}
versions: [{ id: v0, done_when: works }]
grant: {}
stop: { ends_on: ${new Date(Date.now() + 30 * DAY).toISOString().slice(0, 10)} }
`;

export const SETTINGS_BLOCK = {
  enabled: true,
  allowYolo: false,
  maxUsdPerDay: 5,
  maxConcurrent: null,
  maxLevel: 2,
};

export function useMissionsRpc() {
  let dataDir: string;
  let sessions: SQLiteSessionStore;
  let apiKeys: SqliteApiKeyStore;
  let app: ReturnType<typeof createWebApi>['app'];
  let cookie: string;

  const personalities = () =>
    makeStubPersonalityRegistry([{ id: 'pm', name: 'PM' } as PersonalityConfig]);

  /** Seeds an ACTIVE mission `m1` the way the CLI would (actor `cli`), then closes that runtime. */
  async function seedMission(): Promise<void> {
    await writeFile(
      join(dataDir, 'constitution.yaml'),
      'missions:\n  enabled: true\n  maxLevel: 4\n  maxUsdPerDay: 10\n',
    );
    const standalone = createStandaloneMissions({
      storage: new FsStorage(),
      dataDir,
      personalities: personalities(),
      probes: { personalityExists: async () => true, llmKeyPresent: async () => true },
    });
    const saved = await standalone.missions.save({ yaml: charterYaml(), actor: { id: 'cli' } });
    if (!saved.ok) throw new Error(`seed save failed: ${saved.code}`);
    await standalone.missions.transition(
      'm1',
      { state: 'active', expectedCharterSha256: saved.charterSha256 },
      'cli',
    );
    await standalone.dispose();
  }

  /** A DRAFT mission `m2`, saved but never confirmed. */
  async function seedDraft(): Promise<void> {
    await seedMission();
    const standalone = createStandaloneMissions({
      storage: new FsStorage(),
      dataDir,
      personalities: personalities(),
      probes: { personalityExists: async () => true, llmKeyPresent: async () => true },
    });
    const saved = await standalone.missions.save({
      yaml: charterYaml({ id: 'm2' }),
      actor: { id: 'cli' },
    });
    if (!saved.ok) throw new Error(`seed draft failed: ${saved.code}`);
    await standalone.dispose();
  }

  async function boot(extra: { missions?: MissionsRuntime } = {}): Promise<void> {
    ({ app } = createWebApi({
      dataDir,
      sessionStore: sessions,
      memoryBundle: makeStubMemoryBundle(),
      agentLoop: makeStubAgentLoop(),
      personalities: personalities(),
      chatDefaults: { model: 'claude-test', provider: 'anthropic' },
      apiKeys,
      ...extra,
    }));
    const token = await new WebTokenRepository({ dataDir, storage: new FsStorage() }).getOrCreate();
    const exchange = await app.request(`/auth/exchange?t=${token}`, { headers: SAME });
    cookie = (exchange.headers.get('set-cookie') ?? '').split(/;\s*/)[0] ?? '';
    expect(cookie).toBeTruthy();
  }

  beforeEach(async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'ethos-missions-rpc-'));
    sessions = new SQLiteSessionStore(':memory:');
    apiKeys = new SqliteApiKeyStore(':memory:');
  });

  afterEach(async () => {
    sessions.close();
    apiKeys.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  const call = (path: string, input: unknown, headers: Record<string, string>) =>
    app.request(`/rpc/${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ json: input }),
    });
  /** A GET outside `/rpc` (the `/sse/missions/:id/live` stream); aborted by `signal` so the stream ends. */
  const get = (path: string, headers: Record<string, string>, signal?: AbortSignal) =>
    app.request(path, { headers, ...(signal ? { signal } : {}) });
  const as = (): Record<string, string> => ({ cookie, ...SAME });
  const envelope = z.object({ json: z.unknown() });
  const body = async (res: Response): Promise<unknown> => {
    const parsed = envelope.safeParse(await res.json());
    if (!parsed.success) throw new Error(`unexpected response envelope: ${parsed.error.message}`);
    return parsed.data.json;
  };
  const bodyAs = async <T extends z.ZodType>(res: Response, schema: T): Promise<z.infer<T>> => {
    const parsed = schema.safeParse(await body(res));
    if (!parsed.success) throw new Error(`unexpected response shape: ${parsed.error.message}`);
    return parsed.data;
  };
  const errorOf = async (res: Response) =>
    z
      .object({
        code: z.string(),
        status: z.number(),
        message: z.string(),
        data: z.object({ reason: z.string().optional() }).passthrough().optional(),
      })
      .parse(await body(res));

  return {
    get dataDir() {
      return dataDir;
    },
    get cookie() {
      return cookie;
    },
    get apiKeys() {
      return apiKeys;
    },
    personalities,
    seedMission,
    seedDraft,
    boot,
    call,
    get,
    as,
    body,
    bodyAs,
    errorOf,
  };
}
