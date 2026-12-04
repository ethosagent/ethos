---
id: glossary
title: Glossary
lead: "Short, plain definitions of the words you will meet on this map and in the docs. A term that has its own place on the map links to it."
summary: "Two dozen Ethos terms, one sentence each, from personality and turn to gateway and composition root."
docs: { label: "The full glossary", href: /docs/getting-started/glossary }
where:
  - { path: docs/content/getting-started/glossary.md, why: "The full glossary in the docs" }
terms:
  - { term: "Personality", see: section-personality, text: "A folder under `~/.ethos/personalities/` whose files set an agent's identity, tools, model and memory." }
  - { term: "SOUL.md", see: soul-md, text: "The first-person text that tells the agent who it is and how it speaks." }
  - { term: "toolset.yaml", see: toolset-yaml, text: "The list of built-in tools a personality may use." }
  - { term: "config.yaml", see: config-yaml, text: "A personality's settings: name, model, file reach and more. `~/.ethos/config.yaml` is a separate, machine-wide file." }
  - { term: "Turn", see: agent-loop, text: "One message in and one streamed reply out, with any tool calls in between." }
  - { term: "AgentLoop", see: agent-loop, text: "The engine that runs every turn. Every surface drives the same one." }
  - { term: "AgentEvent", see: hooks-and-events, text: "One typed update in the stream a turn produces, such as a piece of text or a finished tool call." }
  - { term: "Hook", see: hooks-and-events, text: "A fixed point in a turn where registered code runs, for example before a tool call." }
  - { term: "Session", see: sessions, text: "One stored conversation. The default store keeps it in SQLite." }
  - { term: "Memory", see: memory, text: "What an agent keeps between sessions: `MEMORY.md` for the personality and `USER.md` for you." }
  - { term: "Tool", see: tools, text: "An action the model can ask for, such as reading a file or running a command." }
  - { term: "LLM provider", see: llm-providers, text: "The adapter between Ethos and one AI model vendor." }
  - { term: "Plugin", see: plugins, text: "An add-on that registers extra tools, hooks, providers or commands." }
  - { term: "MCP", see: mcp-and-acp, text: "Model Context Protocol: a standard way for apps to offer and call tools. Ethos can serve it and can call other MCP servers." }
  - { term: "ACP", see: mcp-and-acp, text: "The JSON-RPC server behind `ethos acp`, for programs that drive Ethos turns directly." }
  - { term: "Gateway", see: gateway, text: "The process that runs chat channels and passes their messages to agents." }
  - { term: "Channel adapter", see: gateway, text: "The code that connects one chat app, such as Telegram or Slack, to the gateway." }
  - { term: "Delivery ledger", see: delivery-ledger, text: "A record of every reply owed to a chat, so a reply that failed to send is retried." }
  - { term: "Surface", see: surfaces, text: "Any place you talk to Ethos: the terminal, the web dashboard, the desktop app or a chat app." }
  - { term: "Cron job", see: cron-and-jobs, text: "A prompt a personality runs on a schedule." }
  - { term: "Sandbox", see: sandboxes, text: "A separate cloud machine where a personality's commands run instead of on your computer." }
  - { term: "Safety kernel", see: safety-kernel, text: "The protections in `packages/safety/` that no other part may weaken." }
  - { term: "Extension", text: "A package under `extensions/` that implements one interface: a provider, a store, a channel adapter or a set of tools." }
  - { term: "Composition root", see: composition-root, text: "`packages/wiring`, the one place where concrete parts are chosen and put together." }
---
Ethos has its own vocabulary. These are the words that come up first, each in one sentence; the docs glossary has every term, with links into the reference.
