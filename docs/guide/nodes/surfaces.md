---
id: surfaces
kind: concept
title: Surfaces
summary: "Every way to talk to Ethos, from the CLI and TUI to the web dashboard, desktop app and chat channels, reads the same AgentEvent stream."
docs: { label: "Why surfaces share one stream", href: /docs/getting-started/architecture-90-seconds/surfaces-and-events }
links:
  - { label: "Use the web dashboard", href: /docs/using/how-to/use-web-dashboard }
  - { label: "Desktop app", href: /docs/platforms/platform-desktop }
edges:
  - { to: app-ethos, kind: implements, why: "`ethos chat`, the terminal surface" }
  - { to: app-web, kind: implements, why: "The React dashboard that `ethos serve` hosts" }
  - { to: app-desktop, kind: implements, why: "The Electron desktop app" }
  - { to: app-tui, kind: implements, why: "The terminal UI" }
  - { to: pkg-surface-kit, kind: implements, why: "One AgentEvent translator with the audience gate, shared by surfaces" }
  - { to: hooks-and-events, kind: relates, why: "Surfaces render the AgentEvent stream" }
---
A surface drives `AgentLoop` and renders its events. The web dashboard, served by `ethos serve`, shows tool cards and usage. The desktop app and the TUI drive the same loop.

`packages/surface-kit` holds the shared translation from `AgentEvent` to what a surface shows, including the audience gate that keeps internal tool progress out of view (rule S4).

Every host that runs a turn passes `roomAudience`; `audience-census.test.ts` checks it.
