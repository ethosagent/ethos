---
id: delivery-ledger
title: Delivery ledger and spool
lead: "The spool and the ledger are two small databases that record every message in and every reply owed, so a crash or a restart does not silently drop a message."
summary: "Two SQLite stores let chat traffic survive a crash: the spool records each message that came in, the ledger each reply owed."
docs: { label: "Recover messages after a crash", href: /docs/using/how-to/recover-messages-after-a-crash }
links:
  - { label: "Glossary: delivery obligation", href: "/docs/getting-started/glossary#delivery-obligation" }
where:
  - { path: extensions/inbound-spool, why: "One row per message received" }
  - { path: extensions/delivery-ledger, why: "One row per reply owed" }
---
The inbound spool writes a row for each message first, and replay answers the unfinished rows on restart. A turn that had started a tool is not re-run; the user is asked to reply `retry`.

The delivery ledger writes a `pending` obligation before each reply and marks it `delivered` only when the adapter returns `ok: true`. A sweep retries what is pending, with backoff, and by default gives up after 10 refusals.

Pinned by `extensions/gateway/src/__tests__/inbound-spool.test.ts` and `extensions/gateway/src/__tests__/delivery-ledger.test.ts`; the store itself is tested in `extensions/delivery-ledger/src/__tests__/delivery-ledger.test.ts`.
