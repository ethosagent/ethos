---
id: agent-loop
kind: concept
title: Agent loop
summary: "AgentLoop is the one runtime: an async generator that takes a user message and streams typed events until the turn is done."
docs: { label: "Ethos in 90 seconds", href: /docs/getting-started/architecture-90-seconds }
links:
  - { label: "Why injection at construction", href: /docs/building/explanation/injection-at-construction }
  - { label: "AgentEvent reference", href: /docs/building/reference/agent-event }
snippet:
  lang: ts
  code: |-
    constructor(config: AgentLoopConfig) {
      this.llm = config.llm;
      this.tools = config.tools ?? new DefaultToolRegistry();
      this.personalities = config.personalities ?? new DefaultPersonalityRegistry();
      this.memory = config.memory ?? new NoopMemoryProvider();
      this.session = config.session ?? new InMemorySessionStore();
      this.hooks = config.hooks ?? new DefaultHookRegistry();
  from: /docs/building/explanation/injection-at-construction
edges:
  - { to: pkg-core, kind: implements, why: "`AgentLoop` lives in `packages/core/src/agent-loop.ts`" }
  - { to: hooks-and-events, kind: relates, why: "Hooks fire at each step of a turn; events stream out of it" }
  - { to: llm-providers, kind: relates, why: "The loop streams each reply from the injected provider" }
  - { to: tools, kind: relates, why: "The loop runs the tool calls the model asks for" }
  - { to: memory, kind: relates, why: "The loop prefetches memory before a turn and syncs it after" }
  - { to: sessions, kind: relates, why: "The loop reads and appends the session's history" }
---
`AgentLoop.run()` returns an `AsyncGenerator<AgentEvent>`. A turn prefetches memory, builds the prompt, streams the model's reply, runs requested tools in parallel and syncs memory, with hooks at each step.

Every collaborator arrives through `AgentLoopConfig` at construction: the LLM provider, the stores and the registries. Core never imports a concrete implementation (Law 2, archcheck `l2-core-no-concrete`).

A caller drains the iterator: `done` is the answer, not the end of the turn, and breaking early skips the turn-end memory flush (`extensions/gateway/src/__tests__/turn-tail.test.ts`).
