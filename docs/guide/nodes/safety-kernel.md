---
id: safety-kernel
kind: concept
title: The safety kernel
summary: "The security kernel holds the safety primitives: injection defence, redaction, network, channel and scanner guards. Extensions cannot weaken them."
docs: { label: "The security boundary", href: /docs/security/security-boundary }
links:
  - { label: "Tool-level controls", href: /docs/security/controls/tools }
edges:
  - { to: pkg-safety, kind: implements, why: "The `packages/safety/*` packages are the kernel's code" }
---
§V of ARCHITECTURE.md lists rules with no exception path. Among them: the toolset is the only authority on tools (S1), outbound dedup has one chokepoint (S3), a hook that guards must block (S5), and inbound text passes injection defence (S6).

The kernel layer depends only on contracts.

Law 11 says nothing outside the kernel may weaken a kernel guarantee. `safety-conformance.test.ts` checks it by behaviour; no static rule exists, a recorded gap.
