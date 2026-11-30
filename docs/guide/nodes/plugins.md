---
id: plugins
kind: concept
title: Plugins
summary: "A plugin adds tools, hooks, providers, slash commands and data sources from one activate() call, and each personality must allow it."
docs: { label: "Create a plugin", href: /docs/building/how-to/create-a-plugin }
links:
  - { label: "Plugin SDK reference", href: /docs/building/reference/plugin-sdk }
edges:
  - { to: pkg-plugin-sdk, kind: implements, why: "The author toolkit: `defineTool`, the plugin API and test helpers" }
  - { to: pkg-plugin-contract, kind: implements, why: "Validates a plugin against the contract major it declares" }
  - { to: hooks-and-events, kind: relates, why: "A plugin registers hooks through the same registry" }
  - { to: tools, kind: relates, why: "A plugin's tools join the registry beside the built-ins" }
---
A plugin uses `@ethosagent/plugin-sdk` to register tools, hooks, LLM and sandbox providers, slash commands and dashboard data sources.

Plugins are default-deny. A plugin's tools reach a personality only when its `config.yaml` lists the plugin under `plugins`; `tool-registry.test.ts` pins this in its `allowedPlugins` cases.

A plugin declares the contract major it was built for. `checkPluginContractMajor` in `packages/plugin-contract` accepts majors 2 to 4 today and refuses one newer than the host.
