---
id: soul-md
kind: concept
title: SOUL.md
summary: "SOUL.md is the personality's identity, written in first-person prose. It is the static base of the system prompt on every turn."
docs: { label: "Create your first personality", href: /docs/using/tutorials/first-personality }
links:
  - { label: "Glossary: SOUL.md", href: "/docs/getting-started/glossary#ethos-md" }
edges:
  - { to: agent-loop, kind: relates, why: "The loop puts SOUL.md at the front of every prompt" }
---
`SOUL.md` is first-person prose: who the agent is and how it speaks.

The prompt is built static first: an injection-defence prelude, then `SOUL.md`, then the room prompt and the injectors, with memory and other per-turn context at the tail. That keeps the prefix byte-identical across turns, so prompt caching works. `prompt-prefix-stability.test.ts` pins that order.

Prose sets the voice. What the agent can do comes from `toolset.yaml`, whatever `SOUL.md` says.
