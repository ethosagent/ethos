---
id: composition-root
kind: concept
title: Wiring, the composition root
summary: "packages/wiring is the only place concrete parts are chosen and put together. createAgentLoop builds the loop that the apps run."
docs: { label: "Why injection at construction", href: /docs/building/explanation/injection-at-construction }
links:
  - { label: "ARCHITECTURE.md, Law 3", href: "https://github.com/ethosagent/ethos/blob/main/ARCHITECTURE.md" }
edges:
  - { to: pkg-wiring, kind: implements, why: "`createAgentLoop` in `packages/wiring/src/index.ts`" }
  - { to: agent-loop, kind: relates, why: "Wiring builds every collaborator the loop is given" }
---
Law 3: only wiring imports concrete extensions by name and assembles them. `createAgentLoop` takes the wiring config, picks the provider, session store, memory backend, tools and safety pieces, and hands them to `AgentLoop`.

archcheck `l3-wiring-composes` covers the import side, and `l5-apps-through-wiring` stops an app from importing an extension directly.

Wiring also owns the teardown: whatever assembles a runtime returns an idempotent `dispose()`, kept in a `DisposerStack` beside the construction.
