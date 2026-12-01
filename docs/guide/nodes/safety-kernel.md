---
id: safety-kernel
title: The safety kernel
lead: "The safety kernel is the set of protections that no personality, plugin or extension may weaken, such as screening incoming text for prompt injection, redacting secrets and guarding network access."
summary: "The security kernel holds the safety primitives: injection defence, redaction, network, channel and scanner guards. Extensions cannot weaken them."
docs: { label: "The security boundary", href: /docs/security/security-boundary }
links:
  - { label: "Tool-level controls", href: /docs/security/controls/tools }
where:
  - { path: packages/safety, why: "The kernel's packages: injection, redact, network, channel, scanner and more" }
related:
  - { to: toolset-yaml, why: "Rule S1: the toolset is the only authority on tools" }
  - { to: gateway, why: "Rule S3: outbound dedup has one chokepoint, in the gateway" }
---
§V of ARCHITECTURE.md lists rules with no exception path. Among them: the toolset is the only authority on tools (S1), outbound dedup has one chokepoint (S3), a hook that guards must block (S5), and inbound text passes injection defence (S6).

The kernel layer depends only on contracts.

Law 11 says nothing outside the kernel may weaken a kernel guarantee. `safety-conformance.test.ts` checks it by behaviour; no static rule exists, a recorded gap.
