---
id: tools
title: Tools
lead: "Tools are the actions an agent can take, such as reading a file, searching the web or running a command. The model asks for a tool; Ethos runs it and hands back the result."
summary: "A tool is a typed function the model can call. The registry runs a turn's calls in parallel and splits an 80,000-character result budget."
docs: { label: "Tool interface reference", href: /docs/building/reference/tool-interface }
links:
  - { label: "Why an 80k result budget", href: /docs/building/explanation/tool-result-budget }
  - { label: "Write your first tool", href: /docs/building/tutorials/write-your-first-tool }
where:
  - { path: packages/core/src/tool-registry.ts, why: "`DefaultToolRegistry`: parallel runs and the result budget" }
  - { path: extensions/tools-file, why: "Built-in file tools: `read_file`, `write_file`, `search_files`" }
---
A tool implements `Tool` from `@ethosagent/types`: a name, a JSON schema, and an `execute(args, ctx)` that returns a `ToolResult`, either `ok: true` with a value or `ok: false` with an error code.

Tools register with `DefaultToolRegistry` at wiring time. When the model asks for several tools at once, `executeParallel` runs them together and splits the result budget (80,000 characters by default) evenly across them. A result over its share is cut and marked truncated.
