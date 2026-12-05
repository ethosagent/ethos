# Public suite adapters

## SWE-bench Verified (Task E2)

### Pinned upstream release

| Item | Value |
| --- | --- |
| Git tag | [`v5.0.1`](https://github.com/SWE-bench/SWE-bench/releases/tag/v5.0.1) |
| Commit | `87ab1f6ced28f75ba73ca899dc759b019310944a` |
| Harness entrypoint | `python -m swebench.harness.run_evaluation` ([`run_evaluation.py`](https://github.com/SWE-bench/SWE-bench/blob/v5.0.1/swebench/harness/run_evaluation.py)) |
| Dataset (Verified) | `princeton-nlp/SWE-bench_Verified` ([evaluation guide](https://github.com/SWE-bench/SWE-bench/blob/v5.0.1/docs/guides/evaluation.md)) |

Ethos pins **v5.0.1** for grading behavior and report field names.

### Instance image naming and registry namespace

Pre-built instance images are named by `ImageSpec.name` in [`image_spec.py`](https://github.com/SWE-bench/SWE-bench/blob/v5.0.1/swebench/image_builder/image_spec.py):

```text
{namespace}/sweb.eval.{arch}.{instance_id}:{tag}
```

- `arch` is `x86_64` for `amd64` (published convention).
- Docker Hub disallows `__` in image names; remote names replace `__` with `_1776_` before joining the namespace.
- `namespace` and `tag` come from the dataset row’s `image` field or from `prepare_images` / registry config. Epoch AI publishes a public mirror (~30 GiB for Verified); see [Epoch AI SWE-bench Docker registry](https://epoch.ai/blog/swebench-docker). Ethos reads the configured registry via `evalSuite.public.swebenchVerified.registry` (plan D12 / F2); the adapter does not pull images.

Each dataset instance includes an `image` string (digest-pinned in Ethos materialized tasks).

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

If the aggregate results JSON **cannot be read** from the path the caller supplies, every instance in that batch is marked `CheckerResult.infra: true` with detail `swebench harness failed without results file`. A non-zero harness exit marks every instance in the batch `infra: true` (detail `swebench harness exited <code>`) even when a report is readable, because a partial report is not trusted. An instance absent from every id list of the report is `infra: true` (detail `not in run report`). Individual ids in `infra_failure_ids` are marked `infra: true` when a results file is present. Enforced by `gradeSwebenchWithExec` and `checkerResultsFromRunReport` (adapters/swebench.ts), pinned by `swebench-adapter.test.ts`.

## Spikes (no adapter code yet)

The τ²-bench (Task E4) and AppWorld (Task E5) spike write-ups, with their go / no-go calls, are in [spikes.md](spikes.md).
