---
id: dependency-law
title: The dependency law
lead: "The dependency law decides which parts of the code may use which: shared definitions at the bottom, then the core, then add-ons, then the apps. A check blocks any import that points the wrong way."
summary: "Imports point one way: contracts, then core, then extensions, then apps. archcheck fails the build on an import that points up."
docs: { label: "Why injection at construction", href: /docs/building/explanation/injection-at-construction }
links:
  - { label: "ARCHITECTURE.md", href: "https://github.com/ethosagent/ethos/blob/main/ARCHITECTURE.md" }
  - { label: "The layer table", href: "https://github.com/ethosagent/ethos/blob/main/architecture.config.ts" }
where:
  - { path: architecture.config.ts, why: "The layer table archcheck enforces" }
  - { path: ARCHITECTURE.md, why: "The laws and why each exists" }
  - { path: packages/types, why: "Contracts: the bottom layer, importing no other package" }
related:
  - { to: composition-root, why: "Wiring is the one layer allowed to import every other" }
  - { to: safety-kernel, why: "The kernel is a layer too: it may import contracts only" }
---
ARCHITECTURE.md §III sets the laws. Contracts in `packages/types` import no internal package. Core imports contracts and imports the kernel only as types (`packages/core/src/__tests__/no-kernel-runtime-imports.test.ts`). Extensions implement contracts and never reach wiring or apps. Apps go through wiring.

`architecture.config.ts` holds the layer table, and archcheck checks it on every commit, push and CI run. Older violations sit in `.archcheck/baseline.json`, which may only shrink.
