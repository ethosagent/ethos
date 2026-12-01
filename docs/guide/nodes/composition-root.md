---
id: composition-root
title: Wiring, the composition root
lead: "The composition root is the one place where Ethos picks the actual parts (which model provider, which storage, which tools) and plugs them into the agent loop."
summary: "packages/wiring is the only place concrete parts are chosen and put together. createAgentLoop builds the loop that the apps run."
docs: { label: "Why injection at construction", href: /docs/building/explanation/injection-at-construction }
links:
  - { label: "ARCHITECTURE.md, Law 3", href: "https://github.com/ethosagent/ethos/blob/main/ARCHITECTURE.md" }
where:
  - { path: packages/wiring/src/index.ts, why: "`createAgentLoop`, which assembles the runtime" }
related:
  - { to: agent-loop, why: "Wiring builds every collaborator the loop is given" }
---
Law 3: only wiring imports concrete extensions by name and assembles them. `createAgentLoop` takes the wiring config, picks the provider, session store, memory backend, tools and safety pieces, and hands them to `AgentLoop`.

archcheck `l3-wiring-composes` covers the import side, and `l5-apps-through-wiring` stops an app from importing an extension directly.

Wiring also owns the teardown: whatever assembles a runtime returns an idempotent `dispose()`, kept in a `DisposerStack` beside the construction.
