---
id: dependency-law
kind: concept
title: The dependency law
summary: "Imports point one way: contracts, then core, then extensions, then apps. archcheck fails the build on an import that points up."
docs: { label: "Why injection at construction", href: /docs/building/explanation/injection-at-construction }
links:
  - { label: "ARCHITECTURE.md", href: "https://github.com/ethosagent/ethos/blob/main/ARCHITECTURE.md" }
  - { label: "The layer table", href: "https://github.com/ethosagent/ethos/blob/main/architecture.config.ts" }
edges:
  - { to: pkg-types, kind: implements, why: "Law 1: the contracts layer imports no other workspace package" }
  - { to: composition-root, kind: relates, why: "Wiring is the one layer allowed to import every other" }
  - { to: safety-kernel, kind: relates, why: "The kernel is a layer too: it may import contracts only" }
---
ARCHITECTURE.md §III sets the laws. Contracts in `packages/types` import no internal package. Core imports contracts and imports the kernel only as types (`packages/core/src/__tests__/no-kernel-runtime-imports.test.ts`). Extensions implement contracts and never reach wiring or apps. Apps go through wiring.

`architecture.config.ts` holds the layer table, and archcheck checks it on every commit, push and CI run. Older violations sit in `.archcheck/baseline.json`, which may only shrink.

This map leaves out edges into `types`, since nearly every package depends on it.
