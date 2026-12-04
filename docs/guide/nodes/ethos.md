---
id: ethos
title: What Ethos is
lead: "Ethos is a toolkit for building AI agents. You describe an agent in a few plain files, and Ethos runs it in your terminal, in chat apps or in a browser."
summary: "A TypeScript agent framework where a personality is a directory of files that sets the agent's prompt, tools, memory and model together."
docs: { label: "What is Ethos?", href: /docs/getting-started/what-is-ethos }
links:
  - { label: "Why Ethos?", href: /docs/getting-started/why-ethos }
  - { label: "Glossary", href: /docs/getting-started/glossary }
  - { label: "Quickstart", href: /docs/using/quickstart }
snippet:
  lang: bash
  code: "curl -fsSL https://ethosagent.ai/install.sh | bash"
  from: /docs/using/quickstart
where:
  - { path: apps/ethos, why: "The `ethos` command, published as `@ethosagent/cli`" }
  - { path: packages/types, why: "The interfaces every part implements" }
related:
  - { to: personality-is-architecture, why: "The idea the framework is built around" }
  - { to: agent-loop, why: "The one runtime that every surface drives" }
---
Ethos is a TypeScript framework for agents that hold a role. A personality lives at `~/.ethos/personalities/<id>/` as three files: `SOUL.md`, `config.yaml` and `toolset.yaml`. Switching personality changes the system prompt, the tools the model may call, the memory scope and the model in one step.

Under the personalities sits one runtime, `AgentLoop`, and a set of interfaces in `@ethosagent/types`. Every surface, from the CLI to the chat channels, drives that same loop.
