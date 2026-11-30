---
id: llm-providers
kind: concept
title: LLM providers
summary: "An LLM provider adapts one vendor API to the LLMProvider interface: complete() streams typed chunks for the loop to consume."
docs: { label: "LLMProvider interface", href: /docs/building/reference/llm-provider-interface }
links:
  - { label: "Configure an LLM provider", href: /docs/using/how-to/configure-providers }
  - { label: "Add an LLM provider", href: /docs/building/tutorials/add-an-llm-provider }
snippet:
  lang: ts
  code: |-
    complete(
      messages: Message[],
      tools: ToolDefinitionLite[],
      options: CompletionOptions,
    ): AsyncIterable<CompletionChunk>
  from: /docs/building/reference/llm-provider-interface
edges:
  - { to: family-llm, kind: implements, why: "The `llm-*` extensions: Anthropic, OpenAI-compatible, Bedrock and more" }
---
`LLMProvider` is an interface in `@ethosagent/types`. Its `complete()` returns `AsyncIterable<CompletionChunk>`, and each provider maps its vendor's stream onto that union. `llm-provider-drift.test.ts` pins the list of chunk variants.

Seven ship under `extensions/llm-*`: Anthropic, Azure, Bedrock, Codex, Gemini, xAI, and an OpenAI-compatible adapter that also reaches OpenRouter and local servers such as Ollama. The loop never imports one: wiring builds the provider from `~/.ethos/config.yaml`, and the personality's `model` keys decide which model answers a turn.
