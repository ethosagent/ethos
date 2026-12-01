---
id: sandboxes
title: Sandboxes
lead: "A sandbox runs an agent's commands on a separate cloud machine instead of your own computer. The machine sleeps while the work waits and wakes up with its files intact."
summary: "A sandbox moves a personality's commands into a cloud box that sleeps while the work waits and wakes with its files."
docs: { label: "Run goals in a cloud sandbox", href: /docs/using/how-to/sandboxes }
links:
  - { label: "Choose a sandbox provider", href: /docs/using/how-to/sandbox-providers }
  - { label: "Add a sandbox provider", href: /docs/building/how-to/add-a-sandbox-provider }
snippet:
  lang: yaml
  code: |-
    execution.sandbox.provider: fake
    execution.sandbox.for.engineer: fake
  from: /docs/using/how-to/sandboxes
where:
  - { path: extensions/execution-sandbox, why: "Lifecycle manager, reapers, egress plan and the provider contract kit" }
related:
  - { to: tools, why: "A sandboxed personality's terminal commands run in the box, not on the host" }
---
Route a personality in `~/.ethos/config.yaml` with `execution.sandbox.for.<id>`. A goal then gets one workspace, `goal:<goal-id>`, which hibernates when the goal parks and is restored for its next command.

A provider implements `SandboxProvider` from `@ethosagent/types`, ten required methods, pinned by `sandbox-provider-method-count.test.ts` (ADR 0013). Six cloud adapters ship; Fly Machines cannot be selected yet and none is live-verified; `fake` registers only with ETHOS_SANDBOX_FAKE=1.

Only `SandboxLifecycleManager` calls a provider's lifecycle methods (`single-owner.test.ts`).
