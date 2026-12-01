# @ethosagent/harness-evolution

## Purpose

Archive of personality variants (plan 05). A variant is a content-addressed manifest over the mutable surface of a personality: the Expression region of `SOUL.md`, `toolset.yaml`, three `context_layering` keys of `config.yaml`, and personality-scoped skills. This package owns the manifest, the surface checker and the archive store. Phase A only: no loop, no mutator, no promotion yet.

## Public surface

Exported from `src/index.ts`.

| Export | Kind | One line |
|---|---|---|
| `variantIdOf`, `canonicalManifest`, `manifestDiff`, `applyOp` | functions | `variantId = sha256(canonicalJson(manifest))`; pure op applier (`MutationOp`) over file contents. |
| `assertVariantPath`, `checkVariantSurface`, `descriptorOf`, `CONFIG_ALLOWLIST` | functions | Allowlist of paths and per-class change rules; MAP-Elites buckets. |
| `SQLiteEvolutionArchive` | class | STRICT SQLite store for `learning/evolution/archive.db`, `synchronous = FULL`, single writer. |
| `VariantManifest`, `MaterializedVariant`, `VariantLoopFactory`, `MutationOp`, ... | types | See `src/types.ts`. |

## Seam

Archcheck layer: `extensions`. Allowed imports: `@ethosagent/types`, `@ethosagent/sqlite`, `@ethosagent/personalities` (parsers only). No `node:fs`: the caller creates the parent directory of `archive.db`. Text scanners (`detectSecrets`, injection patterns) arrive as injected `textChecks`.
