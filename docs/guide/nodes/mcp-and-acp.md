---
id: mcp-and-acp
kind: concept
title: MCP and ACP
summary: "Ethos serves MCP so clients such as Claude Desktop can call it, and ethos acp serves JSON-RPC so another program can drive turns."
docs: { label: "Use Ethos as an MCP server", href: /docs/using/how-to/use-as-mcp-server }
links:
  - { label: "Set up MCP for a personality", href: /docs/using/how-to/set-up-mcp-for-a-personality }
  - { label: "The ethos acp command", href: "/docs/using/reference/cli/gateway-and-serve#ethos-acp" }
snippet:
  lang: bash
  code: "ethos mcp install claude-desktop"
  from: /docs/using/how-to/use-as-mcp-server
edges:
  - { to: app-mcp-server, kind: implements, why: "The MCP server behind `ethos mcp serve`" }
  - { to: app-acp-server, kind: implements, why: "`AcpServer`: JSON-RPC over stdio (`ethos acp`), HTTP and WebSocket (`ethos serve`)" }
  - { to: surfaces, kind: relates, why: "Two more ways in, for other programs instead of people" }
---
`ethos mcp serve` is the operator console: nine tools over the whole install, on stdio by default (HTTP, if enabled, binds loopback only). `ethos mcp serve --personality <id>` publishes one personality as a single `ask` tool, and only when its config sets `mcp_export.enabled: true`.

Calling other MCP servers is set per personality with `mcp_servers`.

`ethos acp` runs `AcpServer` over stdio; `ethos serve` also exposes HTTP and WebSocket. On stdio and WebSocket `prompt` streams `$/stream`; HTTP returns the final text.
