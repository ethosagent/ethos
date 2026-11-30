---
id: build-your-own
kind: concept
title: Build your own
summary: "The quickest way into Ethos is to write a personality: one directory, three files, then switch to it with /personality."
docs: { label: "Create your first personality", href: /docs/using/tutorials/first-personality }
links:
  - { label: "Build on Ethos in ten minutes", href: /docs/building/quickstart }
  - { label: "Write your first tool", href: /docs/building/tutorials/write-your-first-tool }
  - { label: "Add a channel adapter", href: /docs/building/tutorials/add-a-channel-adapter }
snippet:
  lang: bash
  code: |-
    mkdir -p ~/.ethos/personalities/strategist
    cd ~/.ethos/personalities/strategist
  from: /docs/using/tutorials/first-personality
edges:
  - { to: personality-is-architecture, kind: relates, why: "A new personality is the first thing to build" }
  - { to: plugins, kind: relates, why: "A plugin is how new tools and providers ship" }
---
Make `~/.ethos/personalities/<id>/` and add `SOUL.md`, `config.yaml` and `toolset.yaml`. Your directories merge with the built-ins, and one that uses a built-in's id replaces it. The registry checks file times, so an edit applies on the next turn without a restart.

Past that, write a tool or a plugin. A new LLM provider, memory backend or channel adapter is an extension that implements an interface from `@ethosagent/types` and is wired in `packages/wiring`.
