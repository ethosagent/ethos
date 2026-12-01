---
id: gateway
title: The gateway
lead: "The gateway connects your agents to chat apps such as Telegram, Discord and Slack. It takes messages in, handles one message per chat at a time, and sends the replies back."
summary: "The gateway runs chat channels: it takes messages from Telegram, Discord, Slack and others, runs one turn per chat at a time, and sends replies."
docs: { label: "Deploy your first Telegram agent", href: /docs/using/tutorials/first-deploy-telegram }
links:
  - { label: "Channel capability matrix", href: /docs/platforms/channel-capability-matrix }
  - { label: "Run several bots", href: /docs/using/how-to/run-multiple-bots }
  - { label: "Glossary: gateway", href: "/docs/getting-started/glossary#gateway" }
where:
  - { path: extensions/gateway/src/index.ts, why: "The `Gateway` class" }
  - { path: extensions/platform-telegram, why: "One channel adapter; the others sit beside it in `extensions/platform-*`" }
related:
  - { to: delivery-ledger, why: "The gateway writes to the spool and the ledger around every turn" }
---
`ethos gateway start` owns the platform adapters.

- A `SessionLane` per chat queues messages, so a chat runs one turn at a time.
- Every outbound message passes one dedup check, keyed on session, content and, for a reply, the message answered (rule S3, `dedup.test.ts`). Adapters do not dedup.
- Inbound messages go through the spool and replies through the delivery ledger, so a crash costs a retry, not a message.
