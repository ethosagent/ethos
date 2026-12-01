---
id: plugins
title: Plugins
lead: "A plugin is an add-on package that brings new tools, providers or commands into Ethos. A personality only gets a plugin's tools when its settings allow that plugin."
summary: "A plugin adds tools, hooks, providers, slash commands and data sources from one activate() call, and each personality must allow it."
docs: { label: "Create a plugin", href: /docs/building/how-to/create-a-plugin }
links:
  - { label: "Plugin SDK reference", href: /docs/building/reference/plugin-sdk }
where:
  - { path: packages/plugin-sdk, why: "The author toolkit: `defineTool`, the plugin API, test helpers" }
  - { path: packages/plugin-contract, why: "Checks a plugin against the contract major it declares" }
related:
  - { to: hooks-and-events, why: "A plugin registers hooks through the same registry" }
  - { to: tools, why: "A plugin's tools join the registry beside the built-ins" }
---
A plugin uses `@ethosagent/plugin-sdk` to register tools, hooks, LLM and sandbox providers, slash commands and dashboard data sources.

Plugins are default-deny. A plugin's tools reach a personality only when its `config.yaml` lists the plugin under `plugins`; `tool-registry.test.ts` pins this in its `allowedPlugins` cases.

A plugin declares the contract major it was built for. `checkPluginContractMajor` in `packages/plugin-contract` accepts majors 2 to 4 today and refuses one newer than the host.
