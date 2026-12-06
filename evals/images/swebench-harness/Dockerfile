# SWE-bench harness (plan 02b D9): parses the pinned Verified parquet offline at
# import and, later, grades patches with `python -m swebench.harness.run_evaluation`.
# swebench is installed from the exact v5.0.1 commit (extensions/eval-harness/src/
# adapters/README.md), not from PyPI. Its transitive pip dependencies are not pinned, so a
# rebuild can differ; what pins grading is the published image's digest in source
# (SWEBENCH_HARNESS_IMAGE, packages/wiring/src/eval-public-import.ts).
# `datasets` (a swebench dependency) brings pyarrow, which the import reads parquet with.
# The base is pinned by its multi-arch index digest (registry HEAD and `docker buildx imagetools
# inspect python:3.11-slim`, 2026-12-06); apt packages are not pinned.
FROM python:3.11-slim@sha256:7032841967d07aa3353905945dc186901c89b6b319c61425f4439f677a4a8a34

RUN apt-get update \
  && apt-get install -y --no-install-recommends git ca-certificates \
  && rm -rf /var/lib/apt/lists/* \
  && pip install --no-cache-dir "git+https://github.com/SWE-bench/SWE-bench.git@87ab1f6ced28f75ba73ca899dc759b019310944a" \
  && apt-get purge -y git \
  && apt-get autoremove -y

WORKDIR /workspace
