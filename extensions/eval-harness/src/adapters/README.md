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

The repo checkout under test lives at `/testbed` inside the instance image. Ethos attempt workspaces are seeded from that tree (`docker create` + `docker cp`, implemented outside this spike when the CLI wires extraction).

### Evaluation logs and pass/fail fields

Per-instance logs (always under `logs/evaluation/`):

```text
logs/evaluation/<run_id>/<model_name_or_path with / → __>/<instance_id>/
  report.json       # graded outcome
  test_output.txt
  run_instance.log
  patch.diff
```

- `RUN_EVALUATION_LOG_DIR` = `logs/evaluation` ([`constants/__init__.py`](https://github.com/SWE-bench/SWE-bench/blob/v5.0.1/swebench/harness/constants/__init__.py)).
- Per-instance pass/fail: in `report.json`, JSON object keyed by `instance_id`; field **`resolved`** (boolean). Set by `get_eval_report` / `make_run_report` ([`reporting.py`](https://github.com/SWE-bench/SWE-bench/blob/v5.0.1/swebench/harness/reporting.py), [`grading.py`](https://github.com/SWE-bench/SWE-bench/blob/v5.0.1/swebench/harness/grading.py)).

Run-level aggregate (written by `make_run_report` at end of `run_evaluation`):

- Default `report_dir` is `.` (process cwd), not under `logs/evaluation/`.
- File name: `<model_name_or_path with / → __>.<run_id>.json` (see `make_run_report` in `reporting.py` v5.0.1).
- Fields Ethos parses for batch grading:

| Field | Meaning |
| --- | --- |
| `resolved_ids` | Instance passed (patch resolved) |
| `unresolved_ids` | Graded, patch did not resolve |
| `error_ids` | No valid `report.json` |
| `infra_failure_ids` | Classified environment/infra failure (`failure_reasons` may include reasons) |
| `completed_ids` | Instances that produced a `report.json` |

Lists are also counted as `resolved_instances`, `unresolved_instances`, etc., in the same JSON object.

Predictions input (JSONL, one object per line):

```json
{"instance_id": "…", "model_name_or_path": "…", "model_patch": "…"}
```

([evaluation guide](https://github.com/SWE-bench/SWE-bench/blob/v5.0.1/docs/guides/evaluation.md))

### Harness failure → `infra: true`

If the grading `exec` exits non-zero **and** the aggregate results JSON cannot be read from the path passed to the adapter, every instance in that batch is marked `CheckerResult.infra: true` with detail `swebench harness failed without results file`. Individual ids listed in `infra_failure_ids` are also marked `infra: true` when a results file is present.

### D12 alignment note

Plan D12 references reading under `logs/evaluation/<run_id>/` and does not name the v5 aggregate filename (`<model>.<run_id>.json` in `report_dir`). That is an upstream v5.0.1 reporting change, not a conflict with D12’s per-instance `report.json` / `resolved` spike; this README pins v5.0.1 aggregate field names above.