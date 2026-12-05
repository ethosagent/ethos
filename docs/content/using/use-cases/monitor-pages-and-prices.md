---
title: "Monitor pages and prices"
description: "Get a Telegram message when a watched page, listing, price or feed changes, using the web-watchdog recipe or zero-token watchers."
kind: how-to
audience: user
time: "20 min"
updated: 2026-12-05
---

Stop refreshing the same listing every morning. Hand the agent a list of pages; it checks them on a schedule and messages you only when something is new or a price moved. Quiet nights stay quiet.

## Task

Watch web pages for new items or price changes and get alerted in Telegram.

## Result

A **Watchdog** [personality](../../getting-started/glossary.md#personality) (a directory of files that decides the agent's tools, memory, and model) scrapes your watchlist nightly, compares it with what it already reported and sends only the difference. Optionally, plain feeds and static pages are checked by watchers that use no model at all.

## Prereqs

- Ethos installed with a model connected, and `ethos serve` running ([Your first 30 minutes](../tutorials/first-30-minutes.md), steps 1–3).
- Playwright's Chromium: `npx playwright install chromium`. The recipe's browser tools need it, and its preflight blocks the install until they are available (`TOOL_UNAVAILABLE`, `extensions/recipes/src/preflight.ts`).
- A Telegram account for the alert bot.

## Steps

### 1. Install the web-watchdog recipe

In the dashboard, open **Recipes** → **Web watchdog** → **Set up Watchdog**. Set **Check time** (default `0 2 * * *`, 02:00 on the server's clock) and set up **Deliver alerts to** with a @BotFather token, the same way as in [Your first 30 minutes](../tutorials/first-30-minutes.md#4-install-the-morning-briefing-recipe). Click **Review what gets created**, then **Create Watchdog and its 2:00am job**.

### 2. Start or restart the gateway

```bash
ethos gateway start
```

```
✓ Telegram online (412ms)
Listening for messages. Press Ctrl+C to stop.
```

### 3. Give Watchdog its watchlist

Open chat with Watchdog and name each target precisely, one search-results URL rather than a whole site:

```text
Watch https://shop.example.com/search?q=standing+desk for me. Extract each
listing's title and price, and alert me when a new listing appears or a
price drops. Save it to your watchlist.
```

Watchdog keeps the watchlist in memory and one seen-state file per target under its personality directory. A run with no changes replies `[SILENT] No changes.`; output that starts with `[SILENT]` is recorded but not sent (`decideEscalation`, `extensions/cron/src/heartbeat.ts`).

### 4. Watch feeds and static pages without a model (optional)

For an RSS feed or a page whose change you can see in its raw content, a watcher is cheaper: a deterministic check on a schedule, no model call. Add the watcher tools to a personality you created, in its `toolset.yaml`:

```yaml
- watcher_create
- watcher_list
- watcher_pause
- watcher_resume
- watcher_delete
```

Then ask it, from a chat you started:

```text
Create an rss watcher on https://example.com/releases.atom, checking every
hour, and deliver changes to Telegram chat <your-chat-id>.
```

Each watcher has a fire budget (default 20) and an optional expiry, so none runs without end ([Watcher tools reference](../../building/reference/watcher-tools.md#limits)).

## Verify

```bash
ethos cron list --personality web-watchdog
```

```
  nightly-watch (nightly-watch) — ▶ active
    Schedule    : 0 2 * * *
    Personality : web-watchdog
```

Run the watchlist once now with `ethos cron run nightly-watch`; the result prints in the terminal. Ask Watchdog `What's currently in the watchlist?` to see its targets, or a watcher-enabled personality to run `watcher_list`.

## Troubleshoot

| Symptom | Cause | Fix |
|---|---|---|
| The install is blocked with a tool row | Playwright's Chromium is missing | Run `npx playwright install chromium`, then reopen the recipe. |
| A target is reported as `blocked` | The site serves a bot challenge or a 403 | Watchdog's `SOUL.md` tells it to report this once per target. Choose another source for that item. |
| The same item is alerted twice | The site changes listing URLs between visits | Point the target at a page with stable item URLs. |
| `watcher_create needs a turn a person started` | The watcher was requested from a cron or wake turn | Ask for it in a chat you started. |

More: [Recipes reference](../reference/recipes.md#web-watchdog), [Schedule tasks with cron](../how-to/schedule-tasks-with-cron.md), [Browser tools reference](../../building/reference/browser-tools.md).
