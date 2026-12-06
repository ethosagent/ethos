// Grading edges of the SWE-bench adapter (plan 02b D8, final review FR-I1, S4):
// an empty patch is a fail, never infra; an oversize patch is a fail; the
// first `docker create` of an instance image gets the long pull timeout.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  checkerResultsFromRunReport,
  collectSwebenchPatch,
  extractSwebenchWorkspaceFromImage,
  gradeSwebenchWithExec,
  parseSwebenchRunReport,
  SWEBENCH_FIRST_PULL_TIMEOUT_MS,
  SWEBENCH_MAX_PATCH_BYTES,
  type SwebenchPrediction,
} from '../adapters/swebench';
import type { PublicGradeSandbox } from '../adapters/types';

const IMAGE = `swebench/sweb.eval.x86_64.a@sha256:${'c'.repeat(64)}`;
const BASE = 'd16bfe05a744909de4b27f5875fe0d4ed41ce607';
const EMPTY_ID = 'astropy__astropy-12907';

async function emptyPatchReport(): Promise<string> {
  return readFile(join(__dirname, 'fixtures', 'swebench', 'run-report-empty-patch.json'), 'utf8');
}

describe('empty patches (harness v5.0.1 lists them only in empty_patch_ids)', () => {
  it('maps an empty_patch_ids entry to a fail, not infra', async () => {
    const report = parseSwebenchRunReport(await emptyPatchReport());
    expect(report).not.toBeNull();
    const results = checkerResultsFromRunReport(
      report ?? {
        resolved_ids: [],
        unresolved_ids: [],
        error_ids: [],
        infra_failure_ids: [],
        completed_ids: [],
        empty_patch_ids: [],
      },
      ['sympy__sympy-20590', 'django__django-11299', EMPTY_ID, 'missing__missing-1'],
    );
    expect(results.get(EMPTY_ID)).toEqual({
      pass: false,
      score: 0,
      detail: 'empty patch',
      graderCostUsd: 0,
      infra: false,
    });
    expect(results.get('sympy__sympy-20590')?.pass).toBe(true);
    expect(results.get('django__django-11299')?.infra).toBe(false);
    // Absent from every list, empty_patch_ids included: still a harness gap.
    expect(results.get('missing__missing-1')?.infra).toBe(true);
  });

  it('a report without empty_patch_ids still parses', () => {
    expect(parseSwebenchRunReport('{"resolved_ids":[]}')?.empty_patch_ids).toEqual([]);
  });

  it('refuses a malformed empty_patch_ids instead of casting it', () => {
    expect(parseSwebenchRunReport('{"empty_patch_ids":[1]}')).toBeNull();
  });

  it('a blank collected artefact is predicted as "" and graded a fail', async () => {
    let written = '';
    const results = await gradeSwebenchWithExec({
      exec: async () => ({ exitCode: 0, stdout: '' }),
      maxWorkers: 1,
      runId: 'r1',
      datasetName: '/g/harness-dataset.json',
      predictionsPath: '/g/predictions.jsonl',
      resultsPath: '/g/results.json',
      writePredictions: async (_p, jsonl) => {
        written = jsonl;
      },
      readResults: emptyPatchReport,
      modelNameOrPath: 'm',
      patchesByInstanceId: new Map([[EMPTY_ID, '']]),
      attempts: [{ taskId: `engineer/swebench/${EMPTY_ID}`, split: 'heldout', source: 'public' }],
    });
    const line: SwebenchPrediction = JSON.parse(written);
    expect(line.model_patch).toBe('');
    expect(results.get(EMPTY_ID)).toMatchObject({
      pass: false,
      infra: false,
      detail: 'empty patch',
    });
  });
});

describe('patch size cap (S4)', () => {
  function sandbox(result: { exitCode: number; stdout: string; stderr: string }) {
    const cmds: string[][] = [];
    const run: PublicGradeSandbox['run'] = async (_image, cmd) => {
      cmds.push(cmd);
      return result;
    };
    return { cmds, sandbox: { run } };
  }

  it('is 16 MiB', () => {
    expect(SWEBENCH_MAX_PATCH_BYTES).toBe(16 * 1024 * 1024);
  });

  it('bounds the stream in the container: the output goes through head -c cap+1', async () => {
    const s = sandbox({ exitCode: 0, stdout: 'x', stderr: '' });
    await collectSwebenchPatch({
      sandbox: s.sandbox,
      image: IMAGE,
      workspaceDir: '/w',
      baseCommit: BASE,
    });
    expect(s.cmds[0]?.join(' ')).toContain(`| head -c ${SWEBENCH_MAX_PATCH_BYTES + 1}`);
  });

  it('a patch over the cap is a fail with "patch too large", not infra, whatever the exit code', async () => {
    const big = 'a'.repeat(SWEBENCH_MAX_PATCH_BYTES + 1);
    for (const exitCode of [0, 141]) {
      const s = sandbox({ exitCode, stdout: big, stderr: '' });
      expect(
        await collectSwebenchPatch({
          sandbox: s.sandbox,
          image: IMAGE,
          workspaceDir: '/w',
          baseCommit: BASE,
        }),
      ).toEqual({
        pass: false,
        score: 0,
        detail: 'patch too large',
        graderCostUsd: 0,
        infra: false,
      });
    }
  });

  it('a patch of exactly the cap is kept', async () => {
    const exact = 'a'.repeat(SWEBENCH_MAX_PATCH_BYTES);
    const s = sandbox({ exitCode: 0, stdout: exact, stderr: '' });
    const got = await collectSwebenchPatch({
      sandbox: s.sandbox,
      image: IMAGE,
      workspaceDir: '/w',
      baseCommit: BASE,
    });
    expect(got).toEqual({ artefact: exact });
  });
});

describe('workspace extraction timeout', () => {
  it('gives docker create the first-pull timeout (15 min)', async () => {
    const seen: Array<{ timeoutMs?: number } | undefined> = [];
    await extractSwebenchWorkspaceFromImage({
      docker: {
        createContainer: async (_n, _i, opts) => {
          seen.push(opts);
          return { exitCode: 0, stdout: 'cid' };
        },
        cpOut: async () => ({ exitCode: 0, stdout: '' }),
        removeContainer: async () => ({ exitCode: 0, stdout: '' }),
      },
      image: IMAGE,
      containerName: 'n',
      workspaceDir: '/w',
      allowedRoot: '/w',
    });
    expect(SWEBENCH_FIRST_PULL_TIMEOUT_MS).toBe(15 * 60_000);
    expect(seen).toEqual([{ timeoutMs: SWEBENCH_FIRST_PULL_TIMEOUT_MS }]);
  });
});
