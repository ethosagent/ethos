---
id: memory
title: Memory
lead: "Memory is what an agent keeps between conversations, as plain text files you can read: MEMORY.md for what the personality has learned, USER.md for what it knows about you."
summary: "Memory is plain markdown by default: MEMORY.md holds each personality's context and USER.md the person, read before a turn and written after."
docs: { label: "Why MEMORY.md and USER.md", href: /docs/using/explanation/memory-model }
links:
  - { label: "config.yaml memory keys", href: /docs/using/reference/config-yaml/memory }
  - { label: "Memory in shared rooms", href: /docs/using/explanation/memory-model/shared-rooms }
where:
  - { path: extensions/memory-markdown, why: "The default markdown memory backend" }
  - { path: packages/core/src/agent-loop/audience.ts, why: "Keeps private memory out of shared rooms" }
related:
  - { to: sessions, why: "Memory carries context across sessions; a session holds one thread" }
---
`MemoryProvider` has five methods: `prefetch`, `read`, `search`, `sync` and `list`, and `memory-method-count.test.ts` holds it to five. The loop calls `prefetch()` before a turn and `sync()` after it.

Every call carries a scope. A personality reads and writes `personality:<id>` (MEMORY.md); USER.md lives in a separate `user:<userId>` scope. The `memory` key in `~/.ethos/config.yaml` picks the backend: `markdown` (the default), `vector` or `vault`.

In a shared room a turn neither reads nor writes private memory. `packages/core/src/agent-loop/audience.ts` enforces that.
