/**
 * A pinned public benchmark dataset: where the bytes come from, how to verify
 * them, and how its tasks are named. A new SWE-bench-style dataset is one
 * more constant here (plan 02b D1), not a new adapter.
 */
export interface PublicDatasetDescriptor {
  /** Ethos suite id (also the adapter id and cache directory name). */
  suiteId: string;
  /** HuggingFace dataset id. */
  hfDataset: string;
  /** HuggingFace commit sha; the resolve URL names it, so the bytes cannot drift. */
  revision: string;
  /** Files of the split, each pinned by sha256 of its bytes. */
  files: ReadonlyArray<{ path: string; sha256: string }>;
  split: string;
  /** Task id prefix `<personality>/<category>/`; the category is its second segment. */
  taskIdPrefix: string;
  personality: string;
  category: string;
  /**
   * `--dataset_name` handed to the harness. The harness accepts a local
   * `.json` path (adapters/README.md, O3 i), so this is the file the import
   * writes next to `dataset.json`.
   */
  harnessDatasetName: string;
}

/**
 * SWE-bench Verified, 500 rows. The `SWE-bench/` org dataset, not the older
 * `princeton-nlp/` one: harness v5.0.1 reads `image`, `eval_script`,
 * `log_parser` and `eval_type` from each row (`make_test_spec`), and only this
 * revision has them. Every value below was checked against a manual download
 * (adapters/README.md, O1); `swebench-import.test.ts` asserts the literals equal the README's.
 */
export const SWEBENCH_VERIFIED: PublicDatasetDescriptor = {
  suiteId: 'swebench-verified',
  hfDataset: 'SWE-bench/SWE-bench_Verified',
  revision: '78f471bf655a3137b2e8a75af1501690ec009ec3',
  files: [
    {
      path: 'data/test-00000-of-00001.parquet',
      sha256: '030cfd7f2a704c4c0226e7f104c725a3b41230b1d3517f9c915ad7ea5be3fa25',
    },
  ],
  split: 'test',
  taskIdPrefix: 'engineer/swebench/',
  personality: 'engineer',
  category: 'swebench',
  harnessDatasetName: 'harness-dataset.json',
};
