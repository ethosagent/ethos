---
id: personality-is-architecture
kind: concept
title: Personality is architecture
summary: "A personality is structure, not a prompt string: its files decide tools, memory scope, model and file reach, and the runtime enforces them."
docs: { label: "Personality as architecture", href: /docs/building/explanation/personality-as-architecture }
links:
  - { label: "Why personality is the unit", href: /docs/using/explanation/what-is-a-personality }
  - { label: "The built-in personalities", href: /docs/using/explanation/built-in-personalities }
edges:
  - { to: ext-personalities, kind: implements, why: "Ships the built-ins and `FilePersonalityRegistry`" }
  - { to: soul-md, kind: relates, why: "The identity file of a personality" }
  - { to: toolset-yaml, kind: relates, why: "The tool allowlist of a personality" }
  - { to: config-yaml, kind: relates, why: "The settings file of a personality" }
  - { to: memory, kind: relates, why: "Memory scope follows the personality id" }
---
Principle P4 in ARCHITECTURE.md: a personality is a schema-bound component whose fields set tool access, memory scope, model routing, filesystem reach and safety policy.

- `SOUL.md` is the identity.
- `toolset.yaml` is the tool allowlist.
- `config.yaml` holds the name, model, `fs_reach` and the other settings.

Memory follows the id, in scope `personality:<id>`. The schema is frozen: `personality-field-count.test.ts` fails when a field is added without moving the drift gate.
