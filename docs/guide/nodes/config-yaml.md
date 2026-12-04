---
id: config-yaml
title: config.yaml
lead: "config.yaml holds a personality's settings: its name, which AI model it uses, which folders it can reach, and other options such as a spending cap."
summary: "A personality's config.yaml is flat key: value YAML for its name, description, model, file reach, budget and other settings."
docs: { label: "Personality config reference", href: /docs/using/reference/personality-yaml }
links:
  - { label: "The machine-wide config.yaml", href: /docs/using/reference/config-yaml }
snippet:
  lang: bash
  code: |-
    cat > ~/.ethos/personalities/strategist/config.yaml <<'EOF'
    name: Strategist
    description: Long-horizon planning and prioritisation advisor.
    model: claude-opus-4-7
    capabilities: planning, prioritisation, decision-support
    EOF
  from: /docs/using/tutorials/first-personality
where:
  - { path: extensions/personalities/src/config-yaml.ts, why: "`parseConfigYaml()`, the flat key: value parser" }
  - { path: extensions/personalities/data/engineer/config.yaml, why: "The engineer's settings, as an example" }
related:
  - { to: llm-providers, why: "Its `model` keys pick the model for the personality's turns" }
---
Each personality has its own `config.yaml`, parsed by `parseConfigYaml()` in `extensions/personalities`. It is flat: dotted keys such as `fs_reach.read` or `model.default` stand in for nesting.

The built-ins show the range. `engineer` sets `model.trivial`, `model.default` and `model.deep`; `reviewer` sets a single `model`. Other keys cover `fs_reach`, `mcp_servers`, `plugins` and `budgetCapUsd`.

Do not confuse it with `~/.ethos/config.yaml`, the machine-wide file for providers, channels and keys.
