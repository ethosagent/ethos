---
id: hooks-and-events
title: Hooks and events
lead: "Hooks are points in each turn where extra code can step in, for example to check a tool call before it runs. Events are the stream of updates a screen shows while the agent works."
summary: "Hooks let code act at each boundary of a turn, under three execution models. Events are the typed stream that every surface renders."
docs: { label: "Hook execution models", href: /docs/building/explanation/hook-execution-models }
links:
  - { label: "HookRegistry reference", href: /docs/building/reference/hook-registry }
  - { label: "AgentEvent reference", href: /docs/building/reference/agent-event }
where:
  - { path: packages/core/src/hook-registry.ts, why: "`DefaultHookRegistry` and its three execution models" }
---
`HookRegistry` has three execution models:

- **Void** (`fireVoid`): handlers run in parallel and, by default, failures are swallowed.
- **Modifying** (`fireModifying`): handlers run in order, as for `before_tool_call`. A handler that throws is skipped and the rest still run.
- **Claiming** (`fireClaiming`): handlers run in order until one returns `handled: true`. A handler that throws is skipped and the next one is tried.

All three fail open: `DefaultHookRegistry` in `packages/core/src/hook-registry.ts` catches a throwing handler and moves on. Only the void case has a test (`hook-registry.test.ts`).

Rule S5: a hook that guards an action must stop it. A blocked `before_tool_call` skips the tool and still records an error `tool_result`.

The events are `AgentEvent`: `text_delta`, `tool_start`, `tool_end`, `usage`, `done` and more.
