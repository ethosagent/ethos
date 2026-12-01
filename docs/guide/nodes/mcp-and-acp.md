---
id: mcp-and-acp
title: MCP and ACP
lead: "MCP (Model Context Protocol) and ACP let other programs work with Ethos. Over MCP an app such as Claude Desktop can call Ethos as a tool; over ACP a program can run turns directly."
summary: "Ethos serves MCP so clients such as Claude Desktop can call it, and ethos acp serves JSON-RPC so another program can drive turns."
docs: { label: "Use Ethos as an MCP server", href: /docs/using/how-to/use-as-mcp-server }
links:
  - { label: "Set up MCP for a personality", href: /docs/using/how-to/set-up-mcp-for-a-personality }
  - { label: "The ethos acp command", href: "/docs/using/reference/cli/gateway-and-serve#ethos-acp" }
snippet:
  lang: bash
  code: "ethos mcp install claude-desktop"
  from: /docs/using/how-to/use-as-mcp-server
where:
  - { path: apps/mcp-server, why: "The MCP server behind `ethos mcp serve`" }
  - { path: apps/acp-server, why: "`AcpServer`: JSON-RPC over stdio, HTTP and WebSocket" }
related:
  - { to: surfaces, why: "Two more ways in, for other programs instead of people" }
---
`ethos mcp serve` is the operator console: nine tools over the whole install, on stdio by default (HTTP, if enabled, binds loopback only). `ethos mcp serve --personality <id>` publishes one personality as a single `ask` tool, and only when its config sets `mcp_export.enabled: true`.

Calling other MCP servers is set per personality with `mcp_servers`.

`ethos acp` runs `AcpServer` over stdio; `ethos serve` also exposes HTTP and WebSocket. On stdio and WebSocket `prompt` streams `$/stream`; HTTP returns the final text.
