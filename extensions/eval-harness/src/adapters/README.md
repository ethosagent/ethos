# Public suite adapters

## SWE-bench Verified (Task E2)

### Pinned upstream release

| Item | Value |
| --- | --- |
| Git tag | [`v5.0.1`](https://github.com/SWE-bench/SWE-bench/releases/tag/v5.0.1) |
| Commit | `87ab1f6ced28f75ba73ca899dc759b019310944a` |
| Harness entrypoint | `python -m swebench.harness.run_evaluation` ([`run_evaluation.py`](https://github.com/SWE-bench/SWE-bench/blob/v5.0.1/swebench/harness/run_evaluation.py)) |

Ethos pins **v5.0.1** for grading behavior and report field names.

### Dataset pin (spike O1, verified 2026-12-06)

The pin is the `SWEBENCH_VERIFIED` constant in [`public-dataset.ts`](public-dataset.ts).

| Item | Value |
| --- | --- |
| HF dataset | [`SWE-bench/SWE-bench_Verified`](https://huggingface.co/datasets/SWE-bench/SWE-bench_Verified) |
| Revision (commit) | `78f471bf655a3137b2e8a75af1501690ec009ec3` (`main` head, 2026-08-16) |
| Test split file | `data/test-00000-of-00001.parquet` (6,304,616 bytes) |
| sha256 | `030cfd7f2a704c4c0226e7f104c725a3b41230b1d3517f9c915ad7ea5be3fa25` |
| Rows | 500, counted by reading the downloaded parquet (the card also says 500) |

Verified two ways: the [tree API](https://huggingface.co/api/datasets/SWE-bench/SWE-bench_Verified/tree/78f471bf655a3137b2e8a75af1501690ec009ec3?recursive=true) gives `lfs.oid` equal to the sha256, and `shasum -a 256` of a manual download of `.../resolve/<revision>/data/test-00000-of-00001.parquet` gives the same value.

**Why not `princeton-nlp/SWE-bench_Verified`.** That dataset (commit `c104f840cc67f8b6eec6f759ebc8b2693d585d4a`, parquet sha256 `a45b1fe4e2f0c8390b2b2938ac83e92ed5979000856808f3679c07812e9e6dcd`, last modified 2025-02-18) has the old schema: no `image`, `eval_script`, `log_parser` or `eval_type`, and the test lists are JSON strings. Harness v5.0.1 `make_test_spec` ([`harness/utils.py`](https://github.com/SWE-bench/SWE-bench/blob/v5.0.1/swebench/harness/utils.py)) reads exactly those four, so it cannot grade that dataset. The `SWE-bench/` dataset carries them ([dataset card](https://huggingface.co/datasets/SWE-bench/SWE-bench_Verified/blob/78f471bf655a3137b2e8a75af1501690ec009ec3/README.md)).

### Harness v5.0.1 facts (spike O3)

| | Question | Answer | Status |
| --- | --- | --- | --- |
| i | `--dataset_name` accepts a local `.json` path? | Yes. `load_swebench_dataset` reads `.json` (a JSON list), `.jsonl` and `.parquet` paths, else HF ([`harness/utils.py`](https://github.com/SWE-bench/SWE-bench/blob/v5.0.1/swebench/harness/utils.py)). | verified |
| ii | `--namespace` / `--instance_image_tag` flags? | No. `run_evaluation` takes `-d -s -i -p --max_workers --open_file_limit -t -id --rewrite_reports --report_dir --modal` only ([argparse block](https://github.com/SWE-bench/SWE-bench/blob/v5.0.1/swebench/harness/run_evaluation.py)). The image used is the row's own `image` (`make_test_spec`: `image=instance["image"]`). | verified |
| iii | Default namespace and tag | `swebench` and `latest`. `ImageSpec.tag` defaults to `"latest"` ([`image_spec.py`](https://github.com/SWE-bench/SWE-bench/blob/v5.0.1/swebench/image_builder/image_spec.py)); all 500 `image` values in the pinned parquet are `swebench/sweb.eval.x86_64.<id>:latest`. | verified |
| iv | HF rows carry `image` and `difficulty`? | Yes, in the pinned revision. Columns: `base_commit, created_at, difficulty, environment_setup_commit, eval_type, image, instance_id, log_parser, repo, version, patch, test_patch, eval_script, problem_statement, hints_text, FAIL_TO_PASS, PASS_TO_PASS`. `difficulty`: `<15 min fix` 194, `15 min - 1 hour` 261, `1-4 hours` 42, `>4 hours` 3. | verified |
| v | `pyarrow` installed by swebench's deps? | Yes, transitively: `datasets` is a direct dependency ([`pyproject.toml`](https://github.com/SWE-bench/SWE-bench/blob/v5.0.1/pyproject.toml)) and requires `pyarrow` ([`uv.lock`](https://github.com/SWE-bench/SWE-bench/blob/v5.0.1/uv.lock)). | verified from the lock file; not run in an image |

Consequences for the import:

- No flag changes the registry, so a custom `evalSuite.public.swebenchVerified.registry` means rewriting each row's `image` in `harness-dataset.json` to `instanceImageName(registry, id)`. Every other upstream column stays verbatim (`upstreamRowsSchema` is passthrough).
- At the pinned revision `FAIL_TO_PASS` and `PASS_TO_PASS` are parquet `list<string>` columns (arrays), not JSON strings as in `princeton-nlp/`; `upstreamRowsSchema` accepts both.
- `dataset.json` carries the digest-pinned `image` and the mapped `difficulty` (`difficultyOf`).
- `upstreamRowsSchema` does not require `eval_script`, `log_parser`, `eval_type` or `image`; the harness does. They survive via passthrough.

### Instance image naming

Names follow `ImageSpec.name` in [`image_spec.py`](https://github.com/SWE-bench/SWE-bench/blob/v5.0.1/swebench/image_builder/image_spec.py): `{namespace}/sweb.eval.{arch}.{instance_id}:{tag}`, with `__` replaced by `_1776_` (Docker Hub disallows `__`). `instanceImageName(registry, id)` builds it for `x86_64`. Epoch AI publishes a public mirror (~30 GiB for Verified; [Epoch AI](https://epoch.ai/blog/swebench-docker)). The adapter never pulls images.

### `/testbed` layout in instance images

From [`swebench/image_builder/constants`](https://github.com/SWE-bench/SWE-bench/blob/v5.0.1/swebench/image_builder/constants/__init__.py) at v5.0.1:

| Constant | Value |
| --- | --- |
| `CONTAINER_WORKDIR` | `/testbed` |
| `CONTAINER_USER` | `root` |
| `CONTAINER_ENV_NAME` | `testbed` |

The repo checkout under test lives at `/testbed` inside the instance image. Ethos seeds attempt workspaces with `extractSwebenchWorkspaceFromImage` (`docker create` + `docker cp` via injected exec; no image pull in the adapter).

### Evaluation logs and pass/fail fields

Per-instance logs (v5.0.1):

```text
logs/run_evaluation/<run_id>/<model_name_or_path with / → __>/<instance_id>/
  report.json       # graded outcome
  test_output.txt
  run_instance.log
  patch.diff
```

- `RUN_EVALUATION_LOG_DIR` = `logs/run_evaluation` ([`constants/__init__.py`](https://github.com/SWE-bench/SWE-bench/blob/v5.0.1/swebench/harness/constants/__init__.py) at v5.0.1).
- Per-instance pass/fail: in `report.json`, JSON object keyed by `instance_id`; field **`resolved`** (boolean). Set by `get_eval_report` / `make_run_report` ([`reporting.py`](https://github.com/SWE-bench/SWE-bench/blob/v5.0.1/swebench/harness/reporting.py), [`grading.py`](https://github.com/SWE-bench/SWE-bench/blob/v5.0.1/swebench/harness/grading.py)).

Run-level aggregate (written by `make_run_report` at end of `run_evaluation`):

- Default `report_dir` is `.` (process cwd), not under `logs/run_evaluation/`.
- File name: `<model_name_or_path with / → __>.<run_id>.json` (see `make_run_report` in `reporting.py` v5.0.1).
- Fields Ethos parses for batch grading (extra count fields such as `resolved_instances`, `schema_version`, and `failure_reasons` are accepted):

| Field | Meaning |
| --- | --- |
| `resolved_ids` | Instance passed (patch resolved) |
| `unresolved_ids` | Graded, patch did not resolve |
| `error_ids` | No valid `report.json` |
| `infra_failure_ids` | Classified environment/infra failure (`failure_reasons` may include reasons) |
| `completed_ids` | Instances that produced a `report.json` |

Predictions input (JSONL, one object per line; written to `--predictions_path` before the harness runs):

```json
{"instance_id": "…", "model_name_or_path": "…", "model_patch": "…"}
```

([evaluation guide](https://github.com/SWE-bench/SWE-bench/blob/v5.0.1/docs/guides/evaluation.md))

### Harness failure → `infra: true`

If the aggregate results JSON **cannot be read** from the path the caller supplies, every instance in that batch is marked `CheckerResult.infra: true` with detail `swebench harness failed without results file`. A non-zero harness exit marks every instance in the batch `infra: true` (detail `swebench harness exited <code>`) even when a report is readable, because a partial report is not trusted. An instance in `empty_patch_ids` (v5.0.1 drops an empty prediction before grading and lists it only there) is an agent fail, `infra: false` (detail `empty patch`, plan 02b D8; `swebench-grade-edges.test.ts`). An instance absent from every id list of the report is `infra: true` (detail `not in run report`). Individual ids in `infra_failure_ids` are marked `infra: true` when a results file is present. Enforced by `gradeSwebenchWithExec` and `checkerResultsFromRunReport` (adapters/swebench.ts), pinned by `swebench-adapter.test.ts`.

## Grading flow

How a SWE-bench Verified run is graded end to end. Operator view: [Run SWE-bench Verified](../../../../docs/content/using/how-to/run-swe-bench-verified.md).

1. **Import.** `importPublicSuite` (`packages/wiring/src/eval-public-import.ts`) downloads the pinned parquet, checks its sha256, parses it offline in the harness image and writes `dataset.json`, `harness-dataset.json` and `import.json` under `~/.ethos/evals/cache/swebench-verified/<revision>/`. Pinned by `eval-public-import.test.ts`.
2. **Preflight.** `publicSuitePreflight` (`packages/wiring/src/eval-public-suites.ts`) refuses before any spend: socket not opted in, placeholder `SWEBENCH_HARNESS_IMAGE`, Linux, Docker unavailable, `DOCKER_HOST` not the default, or (with `DOCKER_HOST` unset) an active `docker context` endpoint that is not a `unix://` socket. Pinned by `eval-public-preflight.test.ts`.
3. **Agent attempts.** The workspace is extracted from the digest-pinned instance image (`extractSwebenchWorkspaceFromImage`). Each attempt ends with `collect`, not a checker.
4. **Collect.** `collectSwebenchPatch` runs `git diff` in the instance image with the workspace mounted read-only at `/testbed`, `--network none` and `core.attributesFile=/dev/null`, against the row's `base_commit` (HEAD when an old import lacks it). The base-commit choice is pinned by `eval-public-grader.test.ts` ('collects against the task’s base commit'); the read-only mount and `--network none` are pinned by `swebench-adapter.test.ts` ('mounts the workspace ro at /testbed…'). The diff passes through `head -c` in the container, and a patch over `SWEBENCH_MAX_PATCH_BYTES` (16 MiB) is a fail, `patch too large` (`swebench-grade-edges.test.ts`).
5. **Grade.** After the pool, `SuiteRunner` calls `BatchGrader.grade` once (`extensions/eval-harness/src/suite-runner-batch.ts`). `swebenchBatchGrader` (`packages/wiring/src/eval-public-grader.ts`) runs `python -m swebench.harness.run_evaluation` in the harness image with the Docker socket and the grading dir mounted. It is the only code that names the socket (`eval-public-grader.test.ts`, 'names /var/run/docker.sock only in eval-public-grader.ts').
6. **Re-grade.** Infra results are graded again at most `MAX_BATCH_REGRADES` (1) times, then recorded `infra_error`. Each wave then removes its `sweb.eval.*` sibling containers (`isSiblingOf`; `eval-public-grader.test.ts`).
7. **Cancel.** A caller abort skips grading and records the pending attempts `infra_error` with `NOT_GRADED_CANCELLED`. An abort during grading keeps the verdicts already returned and records the rest the same way (`gradePending`; `suite-runner-batch.test.ts`, 'an abort during grading …').
8. **Cleanup.** The grading dir is removed after a harness or grading failure (`eval-public-grader.test.ts`, 'removes the grading dir when ...').

Known limitations, with no enforcer:

- The agent runs on the digest-pinned instance image and the harness grades with the tag-form image from the dataset row. A retag between import and grading can diverge the environments.
- A repository `.gitattributes` filter driver still applies to the collected diff. `core.attributesFile=/dev/null` covers only the user-level file.
- A `git stash` by the agent removes its changes from the patch.
- Progress arrives as a burst at grading time; the UI shows "grading N attempts" per round.
- A crash during grading loses the in-memory pending attempts. No entry point resumes a run (`runEvalSuite` mints a new run id), so a new run pays for them again.
- `publicSuitePreflight` accepts any `unix://` context endpoint, so a local daemon other than the one behind `/var/run/docker.sock` (colima, a rootless socket) passes; grading still mounts `/var/run/docker.sock`.
- A re-import during a run is refused only in the same process (`refuseDuringRun` in `packages/wiring/src/eval-public-import.ts`, over `publicRunActive` in `eval-public-runs.ts`; `eval-public-import.test.ts`, 'importPublicSuite during a run'). The CLI and the web service are separate processes, so an import from one during a run in the other still replaces `harness-dataset.json`.
- `SWEBENCH_MAX_PATCH_BYTES` (16 MiB) caps each patch, not the batch. Pending patches stay in host memory until batch grading, so the worst case is about 16 MiB × attempts: ~800 MiB at the default sample of 50, ~8 GiB at `sample: 0` (all 500).
- The harness image digest is a placeholder until a release publishes it, so import and grading refuse (`assertHarnessImagePublished`, pinned by `eval-public-import.test.ts`).

## Spikes (no adapter code yet)

The τ²-bench (Task E4) and AppWorld (Task E5) spike write-ups, with their go / no-go calls, are in [spikes.md](spikes.md).
