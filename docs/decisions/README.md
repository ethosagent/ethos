These records are plain Markdown for repository readers, not Docusaurus pages and not docs-skill `kind: decision` pages (those are comparison pages under `docs/content/`).

# Architecture decision records

Each record holds rationale and pattern prose moved verbatim out of [ARCHITECTURE.md](../../ARCHITECTURE.md) in a Clarifying amendment (§VI). The law, its enforcer and its `*Enforced by:*` line stay in the constitution. A record explains why; it does not change what is allowed.

Format per line: `NNNN — Title — status — one-line decision`.

0001 — [Runtime boundary: six layers, one direction](0001-runtime-boundary-layers.md) — Accepted — every module belongs to one layer and imports only downward; membership follows role, not directory.
0002 — [Why dependency direction is a law (Laws 1, 2, 3, 5)](0002-law-rationale-dependency-direction.md) — Accepted — contracts stay pure, core stays swappable, one composition root, apps go through wiring.
0003 — [Why extensions, storage and the toolset are laws (Laws 4, 7, 8)](0003-law-rationale-extensions-storage-tools.md) — Accepted — sibling extension edges are legal, Storage guards only the personality boundary, the registry filters by toolset.
0004 — [Why personality, import style, silence and kernel guarantees are laws (Laws 6, 9, 10, 11)](0004-law-rationale-schema-style-kernel.md) — Accepted — the schema defines the personality, imports omit extensions, libraries log through `Logger`, no outside module weakens a kernel guarantee.
0005 — [Extension patterns A-D for sibling dependencies](0005-extension-patterns.md) — Accepted — wrapper, safety decoration, content bundle and protocol bridge are guidance, not validator categories.
0006 — [LLM providers are thin adapters over a transport](0006-llm-provider-authoring.md) — Accepted — a provider never holds a streaming loop; reuse a transport or extract a new one first.
0007 — [Decision providers are thin adapters that return data, not text](0007-decision-provider-authoring.md) — Accepted — one request per call, errors as data, redaction and thresholds stay in Tier 0 wiring.
0008 — [Frozen-schema bump rules and forbidden fields](0008-frozen-schema-bump-rules.md) — Accepted — a bump moves the drift gate in the same commit; voice, emotion and display affordances never become schema fields.
0009 — [An archcheck exception entry carries the §VIII fields in its reason](0009-archcheck-exception-field-mapping.md) — Accepted — five of the eight §VIII fields fold into the single archcheck `reason` string.
0010 — [Two checkers enforce the constitution](0010-validator-operating-model.md) — Accepted — `architecture.config.ts` plus archcheck and `scripts/check-architecture.mjs` never restate each other.
0011 — [The agent saves initiative config directly, after a chat yes](0011-initiative-config-direct-save.md) — Proposed — `InitiativeConfigService` writes `initiatives/*.yaml` after the user's yes, bounded by roots, blocked paths, subset, clamp, strict schema and the definition floor; not `propose_self_amendment`.
0012 — [The world graph is a new contract, and `worlds` joins the protected paths](0012-world-graph-contract.md) — Proposed — `WorldGraphProvider` (14 methods) joins the §VII roster; `worlds` joins the turn deny list and `worlds.yaml` the definition write floor.
0013 — [Sandbox providers are a new contract, and plugins can register one](0013-sandbox-provider-contract.md) — Accepted — `SandboxProvider` (10 required methods, 6 optional, 16 capability fields) joins the §VII roster; `registerSandboxProvider` is additive, major stays 4.
0014 — [The mission charter has one writer](0014-mission-charter-single-writer.md) — Accepted — `MissionCharterService` alone writes `missions/<id>/charter.yaml`; turns are denied by the state-dir list, a terminal or hand edit is detected (`charter_changed_outside_service`), not prevented; no Law 7 text change.
0015 — [A native mission goal gets its shell back, only inside the box](0015-mission-contained-exec-readmit.md) — Accepted — `readmitContainedExec: 'mission-goal'` re-admits `terminal`, `run_code`, `run_tests` and `lint` (never `process_*`) when five conditions hold; one setter in `MissionActBinding.attempt`, a per-call `exec_not_contained` backstop, `process_*` refused `host_process`.
0016 — [A mission can mount one owner workspace folder](0016-mission-owner-workspace-folder.md) — Accepted — optional `workspace.folder` is bind-mounted at `/workspace/repo` after `vetWorkspaceFolder` (preflight and box creation); the box git dir stays outside the mount; `workspace_folder_live` warns that the folder is live.
