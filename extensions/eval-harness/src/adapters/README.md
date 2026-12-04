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

## τ²-bench (Task E4 spike)

Notes-only spike for a future public adapter. No adapter code in E4. Upstream is **[Sierra `tau2-bench`](https://github.com/sierra-research/tau2-bench)** (τ-bench 2.0).

### Pinned upstream release

| Item | Value |
| --- | --- |
| Git tag | [`v2.0.0`](https://github.com/sierra-research/tau2-bench/releases/tag/v2.0.0) |
| Commit | `989d3285ae669e49503324bdb9981bf14fccedeb` |
| Harness CLI | `tau2 run` ([`docs/running-the-benchmark.md`](https://github.com/sierra-research/tau2-bench/blob/main/docs/running-the-benchmark.md), [`docs/cli-reference.md`](https://github.com/sierra-research/tau2-bench/blob/main/docs/cli-reference.md)) |
| Frozen text leaderboard frame | `text-v1` — `tau2 run --benchmark text` (900 calls; manifest `data/tau2/benchmarks/text.json`, binding revision `regional-release-data-v16` per docs) |
| 1.x–comparable frame (legacy) | [`v1.0.1`](https://github.com/sierra-research/tau2-bench/releases/tag/v1.0.1) — release notes state 2.0 scores are **not** comparable to 1.x |

Ethos should pin **v2.0.0** for current text-v1 behaviour and default models. Use v1.0.1 only when comparing to the 1.x leaderboard.

### Can τ² drive an external agent?

**Yes**, for half-duplex (text) runs. τ² treats the agent as pluggable system-under-test:

1. **Registered custom agent** — implement [`HalfDuplexAgent`](https://github.com/sierra-research/tau2-bench/blob/main/src/tau2/agent/README.md) (`generate_next_message`), register via `registry.register_agent_factory(...)`, run with `--agent <name>`. The orchestrator supplies `tools` and `domain_policy`; the agent returns assistant messages and tool calls each turn ([agent architecture](https://github.com/sierra-research/tau2-bench/blob/main/src/tau2/agent/README.md), [registry pattern](https://github.com/sierra-research/tau2-bench/blob/main/AGENTS.md)).
2. **OpenAI-compatible HTTP endpoint** — default `llm_agent` routes the agent through LiteLLM. Point at an external stack with `--agent-llm openai/<model>` and `--agent-llm-args '{"api_base":"…/v1","api_key":"…"}'` ([issue #11 discussion](https://github.com/sierra-research/tau2-bench/issues/11)). The `openai/` prefix is required even for non-OpenAI backends.
3. **Python orchestration API** — wire a custom agent instance into `run_simulation()` / `Orchestrator` without registry ([`docs/running_simulations.md`](https://github.com/sierra-research/tau2-bench/blob/main/docs/running_simulations.md)).

For Ethos, the natural fit is (1): a thin Python `HalfDuplexAgent` that forwards each user/tool message to an Ethos AgentLoop (HTTP or in-process RPC) and maps replies back to `AssistantMessage` + tool calls. Voice (`FullDuplexAgent`, `--audio-native`) is out of scope for a first adapter.

### Can domain tools be exposed over MCP to an Ethos loop?

**Not in upstream τ² alone.** Domain tools are in-process Python `Tool` objects backed by τ² environment state ([`src/tau2/environment/tool.py`](https://github.com/sierra-research/tau2-bench/blob/main/src/tau2/environment/tool.py)); the CLI agent receives them as OpenAI-style function schemas, not MCP.

**Yes with an adapter-owned bridge** (pattern validated outside Sierra):

- [Hugging Face OpenEnv τ² environment](https://huggingface.co/docs/openenv/environments/tau2) documents MCP exposure of domain tools (`get_user_details`, `book_reservation`, …) plus conversation helpers.
- [Claude Code harness tutorial](https://huggingface.co/docs/openenv/tutorials/claude-code-harness) shows an HTTP MCP bridge between a long-lived external agent loop and τ² environment tools.

An Ethos adapter would run (or subprocess) a bridge that maps `Tool.openai_schema` → MCP tools and executes calls against the per-task environment DB. Ethos AgentLoop would use existing MCP client tooling against that bridge while τ² retains the user simulator and reward grading. Sierra does not ship this bridge; it is Ethos adapter scope.

### User-simulator model and version pin

Official **released benchmark** runs (including `text-v1`) pin the user simulator in [`docs/running-the-benchmark.md` → Defaults](https://github.com/sierra-research/tau2-bench/blob/main/docs/running-the-benchmark.md):

| Setting | Released benchmark (`text-v1`, `voice-v2`, …) | Custom run (`--benchmark none`) |
| --- | --- | --- |
| User simulator model | `openai/gpt-5.5` | `gpt-4.1-2025-04-14`, temperature 0 (`intake`: `gpt-5.5`, low) |
| User simulator args | `reasoning_effort: low` | same for intake; otherwise temperature 0 |
| `--seed` | `300` | `300` |

Ethos adapter for leaderboard-comparable text scores should pass:

```bash
--user-llm openai/gpt-5.5 \
--user-llm-args '{"reasoning_effort":"low"}'
```

(v2.0.0 release notes: benchmark user simulator moved from `gpt-4.1` to `gpt-5.5`.) Auxiliary judges (communication check, NL assertions) use separate pinned models in the same defaults table; they affect scoring but are not the user simulator.

### How is pass^k reproduced?

pass^k (“pass hat k”) is the fraction of tasks where **all** k i.i.d. trials succeed, averaged across tasks. Unbiased per-task estimate: \(\binom{c}{k}/\binom{n}{k}\) with \(c\) successes out of \(n\) trials ([τ-bench paper, §pass^k](https://arxiv.org/pdf/2406.12045)).

In τ² 2.0:

1. **`--num-trials k`** on `tau2 run` — run k trials per task; aggregate scoring averages trial success within a task ([Scoring](https://github.com/sierra-research/tau2-bench/blob/main/docs/running-the-benchmark.md#scoring)).
2. **`tau2 run-pass3`** — convenience wrapper for k=3 that reports `pass_hat_3` ([Pass^3 section](https://github.com/sierra-research/tau2-bench/blob/main/docs/running-the-benchmark.md#pass3), [`tau2 run-pass3` in CLI reference](https://github.com/sierra-research/tau2-bench/blob/main/docs/cli-reference.md)).
3. **Post-hoc** — read per-task rewards from `data/simulations/<save-to>/…/results.json` (or cell `results.json` for benchmarks) and apply the combinatorial formula (as in community drivers such as [SMG `run_ab.py`](https://github.com/smg-project/smg/blob/4a035ce3/scripts/tau2/run_ab.py)).

At one trial, reported task success equals pass^1 = pass@1.

### Per-task pass/fail fields (for a future checker)

Each simulation records a binary task reward (0/1) from `reward_basis` (database state, required actions, communicated info, NL assertions). See [Task schema and evaluation](https://github.com/sierra-research/tau2-bench/blob/main/docs/evaluation.md). Cell-level scores aggregate with equal weight across cells (`text-v1`: 18 cells). Infrastructure errors are excluded from the denominator (`error_trials`).

### Go / No-go (E4)

**Go** — text half-duplex τ² is integratable via a registered `HalfDuplexAgent` (or LiteLLM-backed endpoint) plus an adapter-owned MCP bridge for domain tools, with user simulator and pass^k pins documented in upstream v2.0.0.

Voice, full 900-call `text-v1` cost, and MCP bridge implementation remain follow-on work, not blockers for a scoped text adapter spike.

## AppWorld (Task E5 spike)

Notes-only spike for a future public adapter. No adapter code in E5. Upstream is **[StonyBrookNLP/appworld](https://github.com/StonyBrookNLP/appworld)**.

### Pinned upstream release

| Item | Value |
| --- | --- |
| Git tag (latest release) | [`v0.1.3.post1`](https://github.com/StonyBrookNLP/appworld/releases/tag/v0.1.3.post1) |
| Commit | `66ad8099e12188ece0d3fe45e661dbc01880813b` |
| Paper / site | [appworld.dev](https://appworld.dev/) · [arXiv:2407.16064](https://arxiv.org/abs/2407.16064) |
| Evaluator | [`src/appworld/evaluator.py`](https://github.com/StonyBrookNLP/appworld/blob/main/src/appworld/evaluator.py) |
| CLI | [`src/appworld/cli.py`](https://github.com/StonyBrookNLP/appworld/blob/main/src/appworld/cli.py) (`appworld evaluate`, `appworld serve`) |
| Terminal-agent guide | [`guides/evaluating_terminal_agents.md`](https://github.com/StonyBrookNLP/appworld/blob/main/guides/evaluating_terminal_agents.md) |

Upstream notes that **`main` is ahead of v0.1.3.post1**; pin a tag for reproducibility but expect to re-spike before shipping. MCP + multi-server terminal flows landed after the last release tag.

### How agent code reaches AppWorld APIs from inside our sandbox

AppWorld exposes **457 HTTP FastAPI APIs** across simulated day-to-day apps. Agents never touch real external services; calls mutate in-memory/SQLite task databases. Two integration modes matter for Ethos:

**A. In-process Python SDK (baseline agents, lowest hop count)**

- `AppWorld(task_id=…)` loads task DB state and exposes `world.execute("<python>")`, which runs agent-authored code in an IPython shell ([README — execution shell](https://github.com/StonyBrookNLP/appworld/blob/main/README.md)).
- By default the HTTP stack uses FastAPI **TestClient** (no listening server): `apis.spotify.…` / `requester.request(…)` simulate HTTP inside the same process ([README — serverless execution](https://github.com/StonyBrookNLP/appworld/blob/main/README.md)).
- `world.execute` auto-persists DB checkpoints under `{APPWORLD_ROOT}/experiments/outputs/{experiment_name}/tasks/{task_id}/`.

This path does **not** map cleanly to an Ethos AgentLoop in TypeScript unless the adapter subprocesses a Python driver.

**B. Isolated sandbox / terminal agent (recommended for Ethos)**

Documented for agents that only see `.` or a narrow workspace ([`guides/evaluating_terminal_agents.md`](https://github.com/StonyBrookNLP/appworld/blob/main/guides/evaluating_terminal_agents.md)):

1. **Isolate data** — set `APPWORLD_ROOT` away from the agent cwd; `appworld download data --root $APPWORLD_ROOT`.
2. **Start sidecar servers** (adapter-owned, not inside agent fs reach):

   ```bash
   appworld serve multiple \
     --environment "--port 8000" \
     --apis "--port 9000" \
     --mcp "http --port 10000 --output-type content_only" \
     --root $APPWORLD_ROOT
   ```

3. **Activate task state** — `POST /initialize` on the environment server with `task_id`, `remote_apis_url`, `remote_mcp_url` (one active task per API-server process; scale with additional port sets — see [`verify.py` parallel note](https://github.com/StonyBrookNLP/appworld/blob/main/src/appworld/verify.py)).
4. **Agent → APIs** — point the Ethos loop’s MCP client at `http://localhost:10000/mcp/` (HTTP MCP). MCP tools are named like `amazon__show_product` and proxy to the API server ([README — MCP agent framework](https://github.com/StonyBrookNLP/appworld/blob/main/README.md)). Alternate: any MCP client (OpenAI Agents, SmolAgents, Claude/Codex via `mcp-remote`) on the same URL.
5. **Persist outcome** — if the agent does **not** use `world.execute`, call `POST /save` on the environment server with `task_id` before grading ([terminal guide — save](https://github.com/StonyBrookNLP/appworld/blob/main/guides/evaluating_terminal_agents.md)).

Ethos adapter scope: own the server lifecycle, task activation, and MCP endpoint URL injected into the run’s tool surface; keep benchmark data and gold tests outside the agent sandbox.

### How `appworld evaluate` maps to per-task pass/fail

**CLI (single task)**

```bash
appworld evaluate default --task-id "$TASK_ID" --root "$APPWORLD_ROOT"
```

- `default` = experiment name (outputs live under `experiments/outputs/default/`).
- On `main`, `dataset_name` is optional when `--task-id` is set ([`cli.py` `evaluate`](https://github.com/StonyBrookNLP/appworld/blob/main/src/appworld/cli.py)).

**CLI (dataset)**

```bash
appworld evaluate {experiment_name} {dataset_name} --root /path/to/appworld/root
```

**Per-task binary outcome (checker field)**

`evaluate_task` runs DB-state unit tests from the task’s encrypted evaluation module and accumulates results in `TestTracker` ([`evaluator.py`](https://github.com/StonyBrookNLP/appworld/blob/main/src/appworld/evaluator.py)):

| Field | Meaning |
| --- | --- |
| `success` | **Per-task pass** — `pass_count == num_tests` (`TestTracker.success`) |
| `passes` / `failures` | Requirement-level assertions (`requirement`, `label` e.g. `no_op_fail` / `no_op_pass`) |
| `difficulty` | 1–3 from task metadata |
| `num_tests` | Expected test count |

Aggregate metrics use `success` (legacy alias `passes_fully`) per task id for **task goal completion (tgc)**; scenario-level **sgc** groups tasks by generator id.

**Artifacts Ethos should parse**

| Path (relative to `APPWORLD_ROOT`) | Use |
| --- | --- |
| `experiments/outputs/{experiment}/evaluations/{dataset}.json` or `on_only_{task_id}.json` | Batch JSON: `individual[task_id].success` |
| `experiments/outputs/{experiment}/tasks/{task_id}/evaluation/report.md` | Human-readable assertion trace |
| `experiments/outputs/{experiment}/tasks/{task_id}/dbs/` | End-state DBs used for grading |

Grading is **state-based** (final DB vs start + collateral-damage tests), not transcript-based. The agent must call `supervisor.complete_task` (via API/MCP) where required; missing `complete_task` fails relevant tests.

### License

Dual release per [README — License](https://github.com/StonyBrookNLP/appworld/blob/main/README.md) and [LICENSE](https://github.com/StonyBrookNLP/appworld/blob/main/LICENSE):

| Portion | Format | Terms |
| --- | --- | --- |
| **Public** | Plain text in repo (CLI, evaluator shell, guides, tests of public code) | **Apache 2.0** |
| **Protected** | Encrypted `.bundle` (app implementations, API docs/code, tasks, evaluation tests) | **Apache 2.0** plus **public redistribution (and derivatives) must stay encrypted**; training models and serving outputs are **not** redistribution |

Operational requirements: `git lfs pull`, `appworld install` / `appworld download data` to decrypt bundles locally; do not publish decrypted bundle contents. Canary string documented for training-data filtering (`appworld:d17ac3f:…` in README). Contact authors if license blocks a deployment pattern.

### How encrypted data is handled

- Protected code and task data ship as **encrypted `.bundle` archives** (git-LFS on GitHub and in the pip wheel) to limit LLM training leakage ([README — Release Disclaimer](https://github.com/StonyBrookNLP/appworld/blob/main/README.md)).
- Local install unpacks bundles via `appworld install --repo` (after LFS) or pip install hooks; inspection is local-only.
- **Test splits**: `train` / `dev` include setup + solution + evaluation programs; `test_normal` / `test_challenge` ship **evaluation programs only** so agents can score at home without seeing official solutions ([README](https://github.com/StonyBrookNLP/appworld/blob/main/README.md)).
- Evaluator compares agent-produced DB snapshots on disk under the experiment output tree to ground-truth tests inside bundles — Ethos never needs plaintext test sources in the agent sandbox, only the grading CLI against saved `dbs/`.

### Go / No-go (E5)

**Go** — AppWorld exposes a documented HTTP+MCP path for sandboxed external agents, deterministic `success` per task in evaluation JSON, and Apache-2.0-compatible local eval with acceptable operational cost (sidecar servers + isolated `APPWORLD_ROOT`).

Follow-on adapter work: server orchestration per task/worker, mandatory `/save` before `appworld evaluate`, version pin vs fast-moving `main`, and compliance with bundle redistribution rules. Terminal-agent flow is explicitly **experimental** upstream; treat Docker/sidecar hardening as adapter scope, not a benchmark blocker.