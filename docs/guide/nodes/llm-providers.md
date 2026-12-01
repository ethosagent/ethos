---
id: llm-providers
title: LLM providers
lead: "An LLM provider connects Ethos to one AI model vendor, such as Anthropic or OpenAI, so the agent loop can talk to any of them in the same way."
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
where:
  - { path: extensions/llm-anthropic, why: "The Anthropic provider" }
  - { path: extensions/llm-openai-compat, why: "The OpenAI-compatible provider (OpenRouter, Ollama and more)" }
---
`LLMProvider` is an interface in `@ethosagent/types`. Its `complete()` returns `AsyncIterable<CompletionChunk>`, and each provider maps its vendor's stream onto that union. `llm-provider-drift.test.ts` pins the list of chunk variants.

Seven ship under `extensions/llm-*`: Anthropic, Azure, Bedrock, Codex, Gemini, xAI, and an OpenAI-compatible adapter that also reaches OpenRouter and local servers such as Ollama. The loop never imports one: wiring builds the provider from `~/.ethos/config.yaml`, and the personality's `model` keys decide which model answers a turn.
