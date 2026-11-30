---
id: toolset-yaml
kind: concept
title: toolset.yaml
summary: "toolset.yaml is a flat list of tool names. A built-in tool that is not on it is hidden from the model and refused if called."
docs: { label: "Tool-level controls", href: /docs/security/controls/tools }
links:
  - { label: "Create your first personality", href: /docs/using/tutorials/first-personality }
snippet:
  lang: bash
  code: |-
    cat > ~/.ethos/personalities/strategist/toolset.yaml <<'EOF'
    - web_search
    - web_extract
    - read_file
    - search_files
    - memory_read
    - memory_write
    - session_search
    EOF
  from: /docs/using/tutorials/first-personality
edges:
  - { to: tools, kind: relates, why: "Decides which built-in tools a turn may call" }
---
`toolset.yaml` is the allowlist for built-in tools. `DefaultToolRegistry` enforces it twice: `toDefinitions` drops unlisted tools from what the model sees, and `executeParallel` refuses an unlisted call with a `not_available` error result. `tool-registry.test.ts` pins both halves (Law 8, rule S1).

So the built-in `reviewer` cannot write files: its toolset has no `write_file`.

Limits: MCP and plugin tools are gated by the `mcp_servers` and `plugins` allowlists instead, and a tool marked `alwaysInclude` skips the list.
