import { createHash } from 'node:crypto';
import type { PublicDatasetDescriptor } from '@ethosagent/eval-harness';
import type { ExecResult, RunOptions } from '@ethosagent/sandbox-docker';
import { InMemoryStorage } from '@ethosagent/storage-fs';
import { describe, expect, it } from 'vitest';
import {
  HF_DOWNLOAD_TIMEOUT_MS,
  type ImportPublicSuiteOptions,
  importPublicSuite,
  SWEBENCH_HARNESS_IMAGE,
} from '../eval-public-import';
import { markPublicRunActive } from '../eval-public-runs';

const PARQUET = new TextEncoder().encode('pretend-parquet-bytes');
const REAL_HARNESS = `ethosagent/eval-swebench-harness@sha256:${'1'.repeat(64)}`;
const DESCRIPTOR: PublicDatasetDescriptor = {
  suiteId: 'swebench-verified',
  hfDataset: 'Org/Verified',
  revision: 'a'.repeat(40),
  files: [
    { path: 'data/test.parquet', sha256: createHash('sha256').update(PARQUET).digest('hex') },
  ],
  split: 'test',
  taskIdPrefix: 'engineer/swebench/',
  personality: 'engineer',
  category: 'swebench',
  harnessDatasetName: 'harness-dataset.json',
};
const DATA_DIR = '/home/.ethos';
const CACHE = `${DATA_DIR}/evals/cache/swebench-verified/${DESCRIPTOR.revision}`;

function row(n: number, over: Record<string, unknown> = {}): Record<string, unknown> {
  const id = `proj__proj-${n}`;
  return {
    instance_id: id,
    repo: 'proj/proj',
    base_commit: 'b'.repeat(40),
    problem_statement: `issue ${n}`,
    hints_text: 'HINT',
    patch: 'p',
    test_patch: 't',
    FAIL_TO_PASS: ['a'],
    PASS_TO_PASS: ['b'],
    version: '1.0',
    environment_setup_commit: 'c'.repeat(40),
    difficulty: '15 min - 1 hour',
    eval_script: 'pytest',
    log_parser: 'parse',
    eval_type: 'pass_and_fail',
    image: `swebench/sweb.eval.x86_64.proj_1776_proj-${n}:latest`,
    ...over,
  };
}

const digestOf = (ref: string) => `sha256:${createHash('sha256').update(ref).digest('hex')}`;

interface Harness {
  opts: ImportPublicSuiteOptions;
  storage: InMemoryStorage;
  urls: string[];
  sandboxCalls: { image: string; cmd: string[]; opts: RunOptions; seenParquet: boolean }[];
  maxInFlight: () => number;
}

function harness(
  rows: Record<string, unknown>[],
  over: {
    bytes?: Uint8Array<ArrayBuffer>;
    failRegistryFor?: string;
    sandboxResult?: ExecResult;
    registry?: string;
    limit?: number;
    harnessImage?: string;
  } = {},
): Harness {
  const storage = new InMemoryStorage();
  const urls: string[] = [];
  const sandboxCalls: Harness['sandboxCalls'] = [];
  let inFlight = 0;
  let peak = 0;
  const opts: ImportPublicSuiteOptions = {
    storage,
    dataDir: DATA_DIR,
    descriptors: { 'swebench-verified': DESCRIPTOR },
    harnessImage: over.harnessImage ?? REAL_HARNESS,
    ...(over.limit !== undefined ? { limit: over.limit } : {}),
    now: () => 1_700_000_000_000,
    fetch: async (url, init) => {
      urls.push(url);
      if (url.startsWith('https://huggingface.co/')) {
        return new Response(over.bytes ?? PARQUET, { status: 200 });
      }
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 2));
      inFlight -= 1;
      void init;
      if (over.failRegistryFor !== undefined && url.includes(over.failRegistryFor)) {
        return new Response(null, { status: 404 });
      }
      const m = /\/v2\/(.+)\/manifests\/(.+)$/.exec(url);
      return new Response(null, {
        status: 200,
        headers: { 'docker-content-digest': digestOf(`${m?.[1]}:${m?.[2]}`) },
      });
    },
    sandbox: {
      isAvailable: () => true,
      run: async (image, cmd, runOpts = {}) => {
        const mount = runOpts.mounts?.[0];
        const seenParquet =
          mount !== undefined && (await storage.exists(`${mount.hostPath}/test.parquet`));
        sandboxCalls.push({ image, cmd, opts: runOpts, seenParquet });
        return over.sandboxResult ?? { stdout: JSON.stringify(rows), stderr: '', exitCode: 0 };
      },
    },
  };
  return { opts, storage, urls, sandboxCalls, maxInFlight: () => peak };
}

const config = (registry = '') => ({
  evalSuite: { public: { swebenchVerified: { registry } } },
});

async function written(storage: InMemoryStorage): Promise<string[]> {
  return (await storage.list(CACHE)).sort();
}

describe('importPublicSuite', () => {
  it('writes dataset.json, harness-dataset.json and import.json under the revision cache dir', async () => {
    const h = harness([row(1), row(2), row(3, { difficulty: 'odd' })]);
    const summary = await importPublicSuite(config(), 'swebench-verified', h.opts);

    expect(await written(h.storage)).toEqual([
      'dataset.json',
      'harness-dataset.json',
      'import.json',
    ]);
    expect(summary).toMatchObject({
      suiteId: 'swebench-verified',
      revision: DESCRIPTOR.revision,
      imported: 3,
      rows: 3,
      unknownDifficulty: 1,
    });

    const dataset = JSON.parse((await h.storage.read(`${CACHE}/dataset.json`)) ?? '[]');
    expect(dataset[0]).toEqual({
      instance_id: 'proj__proj-1',
      image: `swebench/sweb.eval.x86_64.proj_1776_proj-1@${digestOf('swebench/sweb.eval.x86_64.proj_1776_proj-1:latest')}`,
      problem_statement: 'issue 1',
      difficulty: 'medium',
      base_commit: 'b'.repeat(40),
    });
    expect(dataset[2].difficulty).toBe('hard');

    const harnessRows = JSON.parse((await h.storage.read(`${CACHE}/harness-dataset.json`)) ?? '[]');
    expect(harnessRows).toHaveLength(3);
    expect(harnessRows[0]).toMatchObject(row(1));

    const meta = JSON.parse((await h.storage.read(`${CACHE}/import.json`)) ?? '{}');
    expect(meta).toEqual({
      suiteId: 'swebench-verified',
      hfDataset: 'Org/Verified',
      revision: DESCRIPTOR.revision,
      sha256: DESCRIPTOR.files[0]?.sha256,
      rows: 3,
      limit: null,
      imported: 3,
      unknownDifficulty: 1,
      registry: '',
      importedAt: new Date(1_700_000_000_000).toISOString(),
    });
  });

  it('fetches the pinned commit URL and parses offline in the harness image', async () => {
    const h = harness([row(1)]);
    await importPublicSuite(config(), 'swebench-verified', h.opts);
    expect(h.urls[0]).toBe(
      `https://huggingface.co/datasets/Org/Verified/resolve/${DESCRIPTOR.revision}/data/test.parquet`,
    );
    const call = h.sandboxCalls[0];
    expect(call?.image).toBe(REAL_HARNESS);
    expect(call?.opts.networkMode).toBe('none');
    expect(call?.opts.requireDigest).toBe(true);
    expect(call?.opts.mounts).toHaveLength(1);
    expect(call?.opts.mounts?.[0]?.mode).toBe('ro');
    expect(call?.seenParquet).toBe(true);
    // the temp parquet is gone afterwards
    expect(await h.storage.exists(`${call?.opts.mounts?.[0]?.hostPath}/test.parquet`)).toBe(false);
  });

  it('rewrites image in both files to the configured registry; harness keeps the tag form', async () => {
    const h = harness([row(1)]);
    await importPublicSuite(config('ghcr.io/acme/'), 'swebench-verified', h.opts);
    const name = 'ghcr.io/acme/sweb.eval.x86_64.proj_1776_proj-1';
    const dataset = JSON.parse((await h.storage.read(`${CACHE}/dataset.json`)) ?? '[]');
    expect(dataset[0].image).toBe(
      `${name}@${digestOf(`acme/sweb.eval.x86_64.proj_1776_proj-1:latest`)}`,
    );
    const harnessRows = JSON.parse((await h.storage.read(`${CACHE}/harness-dataset.json`)) ?? '[]');
    expect(harnessRows[0].image).toBe(`${name}:latest`);
    expect(h.urls.some((u) => u.startsWith('https://ghcr.io/v2/acme/'))).toBe(true);
    const meta = JSON.parse((await h.storage.read(`${CACHE}/import.json`)) ?? '{}');
    expect(meta.registry).toBe('ghcr.io/acme/');
  });

  it('writes nothing on a sha256 mismatch and never starts the sandbox', async () => {
    const h = harness([row(1)], { bytes: new TextEncoder().encode('tampered') });
    await expect(importPublicSuite(config(), 'swebench-verified', h.opts)).rejects.toThrow(
      /sha256 mismatch/,
    );
    expect(await h.storage.exists(CACHE)).toBe(false);
    expect(h.sandboxCalls).toHaveLength(0);
  });

  it('times out a dataset download that never answers, writing nothing', async () => {
    const h = harness([row(1)]);
    let signalled = false;
    const opts: ImportPublicSuiteOptions = {
      ...h.opts,
      downloadTimeoutMs: 20,
      fetch: (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          signalled = init?.signal instanceof AbortSignal;
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
        }),
    };
    await expect(importPublicSuite(config(), 'swebench-verified', opts)).rejects.toThrow(
      /timed out after 20 ms/,
    );
    expect(signalled).toBe(true);
    expect(await h.storage.exists(CACHE)).toBe(false);
  });

  it('defaults the dataset download timeout to 10 minutes', () => {
    expect(HF_DOWNLOAD_TIMEOUT_MS).toBe(10 * 60_000);
  });

  it('keeps the first N rows with --limit and resolves only their digests', async () => {
    const rows = Array.from({ length: 9 }, (_, i) => row(i + 1));
    const h = harness(rows, { limit: 5 });
    const summary = await importPublicSuite(config(), 'swebench-verified', h.opts);
    expect(summary).toMatchObject({ imported: 5, rows: 9 });
    const dataset = JSON.parse((await h.storage.read(`${CACHE}/dataset.json`)) ?? '[]');
    expect(dataset.map((r: { instance_id: string }) => r.instance_id)).toEqual(
      [1, 2, 3, 4, 5].map((n) => `proj__proj-${n}`),
    );
    expect(
      JSON.parse((await h.storage.read(`${CACHE}/harness-dataset.json`)) ?? '[]'),
    ).toHaveLength(5);
    expect(h.urls.filter((u) => u.includes('/manifests/'))).toHaveLength(5);
    expect(JSON.parse((await h.storage.read(`${CACHE}/import.json`)) ?? '{}').limit).toBe(5);
  });

  it('aborts with nothing written when a digest lookup fails', async () => {
    const h = harness([row(1), row(2), row(3)], { failRegistryFor: 'proj-2' });
    await expect(importPublicSuite(config(), 'swebench-verified', h.opts)).rejects.toThrow(
      /proj-2/,
    );
    expect(await h.storage.exists(CACHE)).toBe(false);
    expect(await h.storage.exists(`${CACHE}/import.json`)).toBe(false);
  });

  it('resolves at most 8 digests at a time', async () => {
    const rows = Array.from({ length: 30 }, (_, i) => row(i + 1));
    const h = harness(rows);
    await importPublicSuite(config(), 'swebench-verified', h.opts);
    expect(h.maxInFlight()).toBeGreaterThan(1);
    expect(h.maxInFlight()).toBeLessThanOrEqual(8);
  });

  it.each(['image', 'eval_script', 'log_parser', 'eval_type'])(
    'refuses a dataset whose rows lack %s, writing nothing',
    async (col) => {
      const bad = row(2);
      delete bad[col];
      const h = harness([row(1), bad]);
      await expect(importPublicSuite(config(), 'swebench-verified', h.opts)).rejects.toThrow(
        new RegExp(col),
      );
      expect(await h.storage.exists(CACHE)).toBe(false);
    },
  );

  it('refuses when the parse fails (non-zero exit or non-JSON), writing nothing', async () => {
    const failed = harness([], { sandboxResult: { stdout: '', stderr: 'boom', exitCode: 1 } });
    await expect(importPublicSuite(config(), 'swebench-verified', failed.opts)).rejects.toThrow(
      /boom/,
    );
    const junk = harness([], { sandboxResult: { stdout: 'not json', stderr: '', exitCode: 0 } });
    await expect(importPublicSuite(config(), 'swebench-verified', junk.opts)).rejects.toThrow();
    expect(await failed.storage.exists(CACHE)).toBe(false);
    expect(await junk.storage.exists(CACHE)).toBe(false);
  });

  it('refuses an unknown suite id and lists the known ones', async () => {
    const h = harness([row(1)]);
    await expect(importPublicSuite(config(), 'nope', h.opts)).rejects.toThrow(/swebench-verified/);
    expect(h.urls).toHaveLength(0);
  });

  it('refuses a placeholder harness image before any network use', async () => {
    const h = harness([row(1)], { harnessImage: SWEBENCH_HARNESS_IMAGE });
    await expect(importPublicSuite(config(), 'swebench-verified', h.opts)).rejects.toThrow(
      /eval-base-images/,
    );
    expect(h.urls).toHaveLength(0);
  });

  it('refuses when Docker is unavailable', async () => {
    const h = harness([row(1)]);
    h.opts.sandbox = {
      isAvailable: () => false,
      run: async () => ({ stdout: '', stderr: '', exitCode: 1 }),
    };
    await expect(importPublicSuite(config(), 'swebench-verified', h.opts)).rejects.toThrow(
      /Docker/,
    );
    expect(h.urls).toHaveLength(0);
  });

  it('replaces a previous import atomically and writes import.json last', async () => {
    const h = harness([row(1), row(2), row(3)]);
    await importPublicSuite(config(), 'swebench-verified', h.opts);
    const order: string[] = [];
    const real = h.storage.writeAtomic.bind(h.storage);
    h.storage.writeAtomic = async (path, content, o) => {
      order.push(path.slice(CACHE.length + 1));
      await real(path, content, o);
    };
    const again = harness([row(1), row(2), row(3)], { limit: 2 });
    again.opts.storage = h.storage;
    await importPublicSuite(config(), 'swebench-verified', again.opts);
    expect(order).toEqual(['dataset.json', 'harness-dataset.json', 'import.json']);
    expect(JSON.parse((await h.storage.read(`${CACHE}/dataset.json`)) ?? '[]')).toHaveLength(2);
  });

  it('removes import.json before replacing files, so a failed rewrite leaves no manifest', async () => {
    const h = harness([row(1)]);
    await importPublicSuite(config(), 'swebench-verified', h.opts);
    const real = h.storage.writeAtomic.bind(h.storage);
    h.storage.writeAtomic = async (path, content, o) => {
      if (path.endsWith('harness-dataset.json')) throw new Error('disk full');
      await real(path, content, o);
    };
    await expect(importPublicSuite(config(), 'swebench-verified', h.opts)).rejects.toThrow(
      /disk full/,
    );
    expect(await h.storage.exists(`${CACHE}/import.json`)).toBe(false);
  });

  it('reports progress phases', async () => {
    const h = harness([row(1), row(2)]);
    const phases: string[] = [];
    h.opts.onProgress = (p) => phases.push(p.phase);
    await importPublicSuite(config(), 'swebench-verified', h.opts);
    expect(phases).toEqual(
      expect.arrayContaining(['fetch', 'verify', 'parse', 'resolve', 'write']),
    );
  });
});

describe('importPublicSuite temp dirs', () => {
  const CACHE_ROOT = `${DATA_DIR}/evals/cache`;
  const temps = async (storage: InMemoryStorage) =>
    (await storage.list(CACHE_ROOT)).filter((n) => n.startsWith('.import-'));

  it('leaves evals/cache with no .import-* dir after a success and after a failure', async () => {
    const ok = harness([row(1)]);
    await importPublicSuite(config(), 'swebench-verified', ok.opts);
    expect(await temps(ok.storage)).toEqual([]);
    const failed = harness([], { sandboxResult: { stdout: '', stderr: 'boom', exitCode: 1 } });
    await expect(importPublicSuite(config(), 'swebench-verified', failed.opts)).rejects.toThrow();
    expect(await temps(failed.storage)).toEqual([]);
  });

  it('surfaces a temp dir that cannot be removed instead of swallowing it', async () => {
    const h = harness([row(1)]);
    const real = h.storage.remove.bind(h.storage);
    h.storage.remove = async (path, o) => {
      if (path.includes('/.import-')) throw new Error('EBUSY');
      await real(path, o);
    };
    await expect(importPublicSuite(config(), 'swebench-verified', h.opts)).rejects.toThrow(
      /cannot remove the import temp dir .*\.import-.*EBUSY/,
    );
  });

  it('sweeps .import-* dirs older than 1 h at the start, and keeps younger ones', async () => {
    const h = harness([row(1)]);
    const now = 1_700_000_000_000;
    await h.storage.mkdir(`${CACHE_ROOT}/.import-stale`);
    await h.storage.mkdir(`${CACHE_ROOT}/.import-fresh`);
    await h.storage.mkdir(`${CACHE_ROOT}/keep-me`);
    const realMtime = h.storage.mtime.bind(h.storage);
    h.storage.mtime = async (path) => {
      if (path.endsWith('.import-stale')) return now - 60 * 60_000 - 1;
      if (path.endsWith('.import-fresh')) return now - 60 * 60_000 + 1_000;
      return realMtime(path);
    };
    let sweptBeforeFetch = false;
    const fetch = h.opts.fetch;
    h.opts.fetch = async (url, init) => {
      sweptBeforeFetch ||= !(await h.storage.exists(`${CACHE_ROOT}/.import-stale`));
      return (fetch ?? globalThis.fetch)(url, init);
    };
    await importPublicSuite(config(), 'swebench-verified', h.opts);
    expect(sweptBeforeFetch).toBe(true);
    expect((await h.storage.list(CACHE_ROOT)).sort()).toEqual([
      '.import-fresh',
      'keep-me',
      'swebench-verified',
    ]);
  });
});

describe('importPublicSuite during a run', () => {
  it('refuses a re-import while a run of the suite is in progress in this process', async () => {
    const release = markPublicRunActive('swebench-verified');
    const h = harness([row(1)]);
    try {
      await expect(importPublicSuite(config(), 'swebench-verified', h.opts)).rejects.toThrow(
        /a run of swebench-verified is in progress/,
      );
      expect(h.urls).toHaveLength(0);
    } finally {
      release();
    }
    await expect(importPublicSuite(config(), 'swebench-verified', h.opts)).resolves.toMatchObject({
      imported: 1,
    });
  });

  it('refuses at the write phase when a run started during the download', async () => {
    const h = harness([row(1)]);
    let release = () => {};
    h.opts.onProgress = (p) => {
      if (p.phase === 'resolve' && p.done === 0) release = markPublicRunActive('swebench-verified');
    };
    try {
      await expect(importPublicSuite(config(), 'swebench-verified', h.opts)).rejects.toThrow(
        /in progress/,
      );
      expect(await h.storage.exists(CACHE)).toBe(false);
    } finally {
      release();
    }
  });
});
