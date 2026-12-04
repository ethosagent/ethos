---
id: soul-md
title: SOUL.md
lead: "SOUL.md is a plain text file where you describe, in the first person, who the agent is and how it talks."
summary: "SOUL.md is the personality's identity, written in first-person prose. It is the static base of the system prompt on every turn."
docs: { label: "Create your first personality", href: /docs/using/tutorials/first-personality }
links:
  - { label: "Glossary: SOUL.md", href: "/docs/getting-started/glossary#ethos-md" }
where:
  - { path: extensions/personalities/data/engineer/SOUL.md, why: "The engineer's identity, as an example" }
related:
  - { to: agent-loop, why: "The loop puts SOUL.md at the front of every prompt" }
---
`SOUL.md` is first-person prose: who the agent is and how it speaks.

The prompt is built static first: an injection-defence prelude, then `SOUL.md`, then the room prompt and the injectors, with memory and other per-turn context at the tail. That keeps the prefix byte-identical across turns, so prompt caching works. `prompt-prefix-stability.test.ts` pins that order.

Prose sets the voice. What the agent can do comes from `toolset.yaml`, whatever `SOUL.md` says.
