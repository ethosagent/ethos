// `ethos eval import <suite>` (plan 02b D2/D3): fetch the pinned parquet, verify
// its sha256, parse it offline in the harness image, resolve instance-image
// digests, then write `dataset.json`, `harness-dataset.json` and, last,
// `import.json`. A failure before the write phase writes nothing; once writing
// starts `import.json` is removed first, so a half-written import is never
// "imported". Pinned by `__tests__/eval-public-import.test.ts`.

import { randomUUID } from 'node:crypto';
import { basename, join } from 'node:path';
import { type EthosConfig, ethosDir, resolveEvalSuite } from '@ethosagent/config';
import {
  countUnknownDifficulty,
  ethosRowsFrom,
  harnessColumnsSchema,
  instanceImageName,
  PLACEHOLDER_DIGEST,
  type PublicDatasetDescriptor,
  SWEBENCH_VERIFIED,
  type UpstreamRow,
  upstreamRowsSchema,
  verifySha256,
} from '@ethosagent/eval-harness';
import { DockerSandbox } from '@ethosagent/sandbox-docker';
import { FsStorage } from '@ethosagent/storage-fs';
import { EthosError, type Storage } from '@ethosagent/types';
import { EVAL_DOCKER_UNAVAILABLE } from './eval-docker-unavailable';
import { publicRunActive } from './eval-public-runs';
import { type FetchLike, resolveImageDigest } from './eval-registry-digest';

/**
 * The harness image (`evals/images/swebench-harness/Dockerfile`). Images publish
 * only on release (docker-publish `eval-base-images`), so this is the
 * unpublished placeholder until a follow-up commit pins the first published
 * digest. `assertHarnessImagePublished` refuses it; pinned by
 * `eval-public-import.test.ts`.
 */
export const SWEBENCH_HARNESS_IMAGE = `ethosagent/eval-swebench-harness@sha256:${'f'.repeat(64)}`;

/** The dataset download (headers and body) gives up after this; pinned by `eval-public-import.test.ts`. */
export const HF_DOWNLOAD_TIMEOUT_MS = 10 * 60_000;

/** Digest lookups in flight at once (plan 02b D3). */
const DIGEST_CONCURRENCY = 8;
const PARSE_TIMEOUT_MS = 300_000;
const PARSE_MEMORY_MB = 2048;
/** A `.import-*` temp dir older than this is a crashed import's leftover and is swept. */
const STALE_TEMP_MS = 60 * 60_000;
const TEMP_PREFIX = '.import-';

/** Public datasets `ethos eval import` knows; a new one is a descriptor constant (plan 02b D1). */
export const PUBLIC_DATASETS: Readonly<Record<string, PublicDatasetDescriptor>> = {
  [SWEBENCH_VERIFIED.suiteId]: SWEBENCH_VERIFIED,
};

/** Throws unless `image` is a published (non-placeholder) digest-pinned harness image. */
export function assertHarnessImagePublished(image: string): void {
  if (PLACEHOLDER_DIGEST.test(image)) {
    throw new EthosError({
      code: 'INVALID_INPUT',
      cause: `the SWE-bench harness image is not published yet: ${image} is the placeholder digest, and the docker-publish workflow's eval-base-images job publishes it on release`,
      action:
        'Run the docker-publish workflow (job eval-base-images), then pin the published digest in SWEBENCH_HARNESS_IMAGE.',
    });
  }
}

type ImportSandbox = Pick<DockerSandbox, 'run' | 'isAvailable'>;

export interface ImportProgress {
  phase: 'fetch' | 'verify' | 'parse' | 'resolve' | 'write';
  done?: number;
  total?: number;
}

export interface ImportPublicSuiteOptions {
  /** Keep the first N rows in dataset order. */
  limit?: number;
  /** Default: global `fetch`. */
  fetch?: FetchLike;
  /** Default: `HF_DOWNLOAD_TIMEOUT_MS`. */
  downloadTimeoutMs?: number;
  /** Default: a `DockerSandbox` probed with `docker info`. */
  sandbox?: ImportSandbox;
  /** Default: `FsStorage`. */
  storage?: Storage;
  /** Default: `ethosDir()`. */
  dataDir?: string;
  /** Default: `PUBLIC_DATASETS`. */
  descriptors?: Readonly<Record<string, PublicDatasetDescriptor>>;
  /** Default: `SWEBENCH_HARNESS_IMAGE`. */
  harnessImage?: string;
  now?: () => number;
  onProgress?: (p: ImportProgress) => void;
}

export interface ImportSummary {
  suiteId: string;
  revision: string;
  /** Rows written. */
  imported: number;
  /** Rows in the upstream file. */
  rows: number;
  /** Imported rows whose difficulty label is not an upstream label (they count as `hard`). */
  unknownDifficulty: number;
}

const PARSE_SCRIPT = [
  'import json, sys',
  'import pyarrow.parquet as pq',
  'sys.stdout.write(json.dumps(pq.read_table(sys.argv[1]).to_pylist(), default=str))',
].join('\n');

function importError(cause: string, action: string): EthosError {
  return new EthosError({ code: 'INVALID_INPUT', cause, action });
}

/** Grading reads harness-dataset.json, which an import replaces (`eval-public-runs.ts`). */
function refuseDuringRun(suiteId: string): void {
  if (publicRunActive(suiteId)) {
    throw importError(
      `a run of ${suiteId} is in progress; re-importing now would replace the dataset its grading reads`,
      'Wait for the run to finish, then re-run the import.',
    );
  }
}

async function mapPool<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  let failure: { error: unknown } | undefined;
  const worker = async (): Promise<void> => {
    while (failure === undefined && next < items.length) {
      const i = next++;
      try {
        out[i] = await fn(items[i] as T);
      } catch (error) {
        failure ??= { error };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
  if (failure !== undefined) throw failure.error;
  return out;
}

async function download(fetch: FetchLike, url: string, timeoutMs: number): Promise<Uint8Array> {
  const signal = AbortSignal.timeout(timeoutMs);
  const failed = (err: unknown): EthosError =>
    importError(
      `cannot download ${url}: ${
        err instanceof Error && err.name === 'TimeoutError'
          ? `timed out after ${timeoutMs} ms`
          : err instanceof Error
            ? err.message
            : String(err)
      }`,
      'Check the network connection, then re-run the import.',
    );
  let res: Response;
  try {
    res = await fetch(url, { signal });
  } catch (err) {
    throw failed(err);
  }
  if (!res.ok) {
    throw importError(
      `download of ${url} answered ${res.status}`,
      'Check the network connection, then re-run the import.',
    );
  }
  try {
    return new Uint8Array(await res.arrayBuffer());
  } catch (err) {
    throw failed(err);
  }
}

/** Parse the verified parquet offline: `--network none`, the file mounted read-only. */
async function parseParquet(
  storage: Storage,
  sandbox: ImportSandbox,
  image: string,
  tmpDir: string,
  fileName: string,
  bytes: Uint8Array,
): Promise<unknown> {
  await storage.mkdir(tmpDir);
  try {
    await storage.write(join(tmpDir, fileName), bytes);
    const result = await sandbox.run(
      image,
      ['python', '-I', '-c', PARSE_SCRIPT, `/import/${fileName}`],
      {
        requireDigest: true,
        networkMode: 'none',
        memoryMb: PARSE_MEMORY_MB,
        timeoutMs: PARSE_TIMEOUT_MS,
        mounts: [{ hostPath: tmpDir, containerPath: '/import', mode: 'ro' }],
      },
    );
    if (result.exitCode !== 0) {
      throw importError(
        `parsing the parquet in the harness image failed (exit ${result.exitCode}): ${result.stderr.trim().slice(-500)}`,
        'Check that Docker can run the harness image, then re-run the import.',
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(result.stdout);
    } catch {
      throw importError(
        'the harness image returned output that is not JSON',
        'Re-run the import; if it persists the harness image is wrong.',
      );
    }
    await removeTemp(storage, tmpDir);
    return parsed;
  } catch (err) {
    // The parse error wins; a leftover dir is swept by the next import (`sweepStaleTemps`).
    await storage.remove(tmpDir, { recursive: true }).catch(() => undefined);
    throw err;
  }
}

async function removeTemp(storage: Storage, dir: string): Promise<void> {
  try {
    await storage.remove(dir, { recursive: true });
  } catch (err) {
    throw importError(
      `cannot remove the import temp dir ${dir}: ${err instanceof Error ? err.message : String(err)}`,
      'Delete the directory by hand, then re-run the import.',
    );
  }
}

/** Remove `.import-*` dirs under `cacheRoot` older than `STALE_TEMP_MS`; a younger one may be a live import. */
async function sweepStaleTemps(storage: Storage, cacheRoot: string, now: number): Promise<void> {
  for (const name of await storage.list(cacheRoot)) {
    if (!name.startsWith(TEMP_PREFIX)) continue;
    const dir = join(cacheRoot, name);
    const mtime = await storage.mtime(dir);
    if (mtime !== null && now - mtime > STALE_TEMP_MS) await removeTemp(storage, dir);
  }
}

/** The upstream rows, and each row's harness `image` as `harnessColumnsSchema` parsed it. */
function validateRows(raw: unknown): { rows: UpstreamRow[]; images: Map<string, string> } {
  const parsed = upstreamRowsSchema.safeParse(raw);
  if (!parsed.success) {
    throw importError(
      `the dataset rows do not match the expected schema: ${parsed.error.issues[0]?.message ?? 'invalid'} at ${parsed.error.issues[0]?.path.join('.') ?? ''}`,
      'The pinned dataset changed shape; do not use this file.',
    );
  }
  const images = new Map<string, string>();
  for (const row of parsed.data) {
    const cols = harnessColumnsSchema.safeParse(row);
    if (!cols.success) {
      const column = String(cols.error.issues[0]?.path[0] ?? 'unknown');
      throw importError(
        `row ${row.instance_id} lacks the harness column ${column}`,
        'This dataset revision cannot be graded by harness v5.0.1; use the SWE-bench/ dataset.',
      );
    }
    images.set(row.instance_id, cols.data.image);
  }
  return { rows: parsed.data, images };
}

/**
 * Import a public suite's pinned dataset into `<dataDir>/evals/cache/<suiteId>/<revision>/`.
 * `config` supplies `evalSuite.public.swebenchVerified.registry`.
 */
export async function importPublicSuite(
  config: Pick<EthosConfig, 'evalSuite'>,
  suiteId: string,
  options: ImportPublicSuiteOptions = {},
): Promise<ImportSummary> {
  const descriptors = options.descriptors ?? PUBLIC_DATASETS;
  const descriptor = descriptors[suiteId];
  if (descriptor === undefined) {
    throw importError(
      `unknown public suite ${JSON.stringify(suiteId)} (known: ${Object.keys(descriptors).join(', ')})`,
      `Use one of: ${Object.keys(descriptors).join(', ')}.`,
    );
  }
  const file = descriptor.files[0];
  if (file === undefined || descriptor.files.length !== 1) {
    throw importError(
      `${suiteId} pins ${descriptor.files.length} files; import supports exactly one`,
      'Fix the descriptor.',
    );
  }
  refuseDuringRun(descriptor.suiteId);
  const harnessImage = options.harnessImage ?? SWEBENCH_HARNESS_IMAGE;
  assertHarnessImagePublished(harnessImage);
  const sandbox =
    options.sandbox ??
    (await (async () => {
      const probed = new DockerSandbox();
      await probed.init();
      return probed;
    })());
  if (!sandbox.isAvailable()) {
    throw importError(EVAL_DOCKER_UNAVAILABLE.cause, EVAL_DOCKER_UNAVAILABLE.action);
  }

  const storage = options.storage ?? new FsStorage();
  const dataDir = options.dataDir ?? ethosDir();
  const fetch = options.fetch ?? ((url, init) => globalThis.fetch(url, init));
  const now = options.now ?? Date.now;
  const progress = options.onProgress ?? (() => {});
  const registry = resolveEvalSuite(config).public.swebenchVerified.registry;
  const cacheRoot = join(dataDir, 'evals', 'cache');
  const cacheDir = join(cacheRoot, descriptor.suiteId, descriptor.revision);

  await sweepStaleTemps(storage, cacheRoot, now());
  progress({ phase: 'fetch' });
  const url = `https://huggingface.co/datasets/${descriptor.hfDataset}/resolve/${descriptor.revision}/${file.path}`;
  const bytes = await download(fetch, url, options.downloadTimeoutMs ?? HF_DOWNLOAD_TIMEOUT_MS);
  progress({ phase: 'verify' });
  verifySha256(bytes, file.sha256);

  progress({ phase: 'parse' });
  const tmpDir = join(cacheRoot, `${TEMP_PREFIX}${randomUUID()}`);
  const { rows: all, images } = validateRows(
    await parseParquet(storage, sandbox, harnessImage, tmpDir, basename(file.path), bytes),
  );
  const kept = options.limit === undefined ? all : all.slice(0, options.limit);

  // The harness v5.0.1 reads each row's own `image`; a configured registry
  // replaces it in both files (adapters/README.md, O3 ii).
  const imageOf = (row: UpstreamRow): string =>
    registry.trim() === ''
      ? (images.get(row.instance_id) ?? '')
      : instanceImageName(registry, row.instance_id);
  let resolved = 0;
  progress({ phase: 'resolve', done: 0, total: kept.length });
  const digests = new Map<string, string>();
  await mapPool(kept, DIGEST_CONCURRENCY, async (row) => {
    digests.set(row.instance_id, await resolveImageDigest(fetch, imageOf(row)));
    resolved += 1;
    progress({ phase: 'resolve', done: resolved, total: kept.length });
  });

  const unknownDifficulty = countUnknownDifficulty(kept);
  const dataset = ethosRowsFrom(kept, digests);
  const harnessRows = kept.map((row) => ({ ...row, image: imageOf(row) }));
  const meta = {
    suiteId: descriptor.suiteId,
    hfDataset: descriptor.hfDataset,
    revision: descriptor.revision,
    sha256: file.sha256,
    rows: all.length,
    limit: options.limit ?? null,
    imported: kept.length,
    unknownDifficulty,
    registry,
    importedAt: new Date(now()).toISOString(),
  };

  refuseDuringRun(descriptor.suiteId);
  progress({ phase: 'write' });
  await storage.mkdir(cacheDir);
  const metaPath = join(cacheDir, 'import.json');
  if (await storage.exists(metaPath)) await storage.remove(metaPath);
  await storage.writeAtomic(join(cacheDir, 'dataset.json'), JSON.stringify(dataset));
  await storage.writeAtomic(
    join(cacheDir, descriptor.harnessDatasetName),
    JSON.stringify(harnessRows),
  );
  await storage.writeAtomic(metaPath, `${JSON.stringify(meta, null, 2)}\n`);

  return {
    suiteId: descriptor.suiteId,
    revision: descriptor.revision,
    imported: kept.length,
    rows: all.length,
    unknownDifficulty,
  };
}
