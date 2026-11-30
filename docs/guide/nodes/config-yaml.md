---
id: config-yaml
kind: concept
title: config.yaml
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
edges:
  - { to: llm-providers, kind: relates, why: "Its `model` keys pick the model for the personality's turns" }
---
Each personality has its own `config.yaml`, parsed by `parseConfigYaml()` in `extensions/personalities`. It is flat: dotted keys such as `fs_reach.read` or `model.default` stand in for nesting.

The built-ins show the range. `engineer` sets `model.trivial`, `model.default` and `model.deep`; `reviewer` sets a single `model`. Other keys cover `fs_reach`, `mcp_servers`, `plugins` and `budgetCapUsd`.

Do not confuse it with `~/.ethos/config.yaml`, the machine-wide file for providers, channels and keys.
