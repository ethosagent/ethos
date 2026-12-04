---
id: surfaces
title: Surfaces
lead: "A surface is any place you talk to Ethos: the terminal, the terminal UI, the web dashboard, the desktop app or a chat app. They all show the same stream of updates."
summary: "Every way to talk to Ethos, from the CLI and TUI to the web dashboard, desktop app and chat channels, reads the same AgentEvent stream."
docs: { label: "Why surfaces share one stream", href: /docs/getting-started/architecture-90-seconds/surfaces-and-events }
links:
  - { label: "Use the web dashboard", href: /docs/using/how-to/use-web-dashboard }
  - { label: "Desktop app", href: /docs/platforms/platform-desktop }
where:
  - { path: apps/web, why: "The React dashboard that `ethos serve` hosts" }
  - { path: apps/desktop, why: "The Electron desktop app" }
  - { path: apps/tui, why: "The terminal UI" }
  - { path: packages/surface-kit, why: "Shared AgentEvent translation with the audience gate" }
related:
  - { to: hooks-and-events, why: "Surfaces render the AgentEvent stream" }
---
A surface drives `AgentLoop` and renders its events. The web dashboard, served by `ethos serve`, shows tool cards and usage. The desktop app and the TUI drive the same loop.

`packages/surface-kit` holds the shared translation from `AgentEvent` to what a surface shows, including the audience gate that keeps internal tool progress out of view (rule S4).

Every host that runs a turn passes `roomAudience`; `audience-census.test.ts` checks it.
