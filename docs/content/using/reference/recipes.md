---
title: "Recipes reference"
description: "The recipes that ship with Ethos: what each one creates or attaches, its inputs and defaults, what it needs, and how to install it from the web dashboard."
kind: reference
audience: user
slug: recipes
updated: 2026-12-05
---

## Synopsis {#synopsis}

A recipe is a shipped bundle that writes a [personality](../../getting-started/glossary.md#personality) (a directory of files that decides the agent's tools, memory, and model), its scheduled jobs, and optionally a Telegram bot and MCP attachment, in one install. Five recipes ship. The catalog is fixed in code; there are no user-authored recipes.

## Source {#source}

| Part | File |
|---|---|
| Catalog | [`extensions/recipes/src/data/index.ts`](https://github.com/ethosagent/ethos/blob/main/extensions/recipes/src/data/index.ts) (`RECIPES`) |
| Bundle schema | [`extensions/recipes/src/schema.ts`](https://github.com/ethosagent/ethos/blob/main/extensions/recipes/src/schema.ts) |
| Preflight | [`extensions/recipes/src/preflight.ts`](https://github.com/ethosagent/ethos/blob/main/extensions/recipes/src/preflight.ts) |
| Install | [`apps/web-api/src/services/recipes.service.ts`](https://github.com/ethosagent/ethos/blob/main/apps/web-api/src/services/recipes.service.ts) |
| Web pages | [`apps/web/src/pages/Recipes.tsx`](https://github.com/ethosagent/ethos/blob/main/apps/web/src/pages/Recipes.tsx), [`apps/web/src/pages/RecipeDetail.tsx`](https://github.com/ethosagent/ethos/blob/main/apps/web/src/pages/RecipeDetail.tsx) |

## Recipes {#recipes}

| Id | Title | Mode | Writes | Job (default schedule) | Delivers to |
|---|---|---|---|---|---|
| `morning-briefing` | Morning briefing | create | `briefer` (Briefer) | `morning briefing` (`20 6 * * *`) | A Telegram chat |
| `obsidian-second-brain` | Obsidian second brain | both | `obsidian-archivist` (Archivist), or attaches | `vault-consolidation` (`30 23 * * *`) | The web dashboard |
| `link-archiver` | Link archiver | create | `archiver` (Archiver) | `weekly-digest` (`0 9 * * 0`) | The web dashboard |
| `web-watchdog` | Web watchdog | create | `web-watchdog` (Watchdog) | `nightly-watch` (`0 2 * * *`) | A Telegram chat |
| `heartbeat` | Heartbeat check-in | attach | Attaches to a personality you created | `heartbeat` (`0 */3 * * *`, active 09:00–21:00) | The web dashboard |

Modes: `create` writes a new personality; `attach` adds a SOUL section, tools and the job to one you choose; `both` lets you pick. Schedules are cron expressions on the server's local clock.

## Install {#install}

Recipes install from the web dashboard only; the CLI has no recipe command. Run `ethos serve`, sign in, open **Recipes** in the sidebar and pick one. The steps are **The recipe** → **Needs you** → **Preview** → **Install** → **Working**. The install button names the outcome, for example **Create Briefer and its 6:20am job**.

| Behaviour | Detail |
|---|---|
| Preflight | Each unmet requirement is one row with the action that clears it; a blocking row disables the install (`RECIPE_BLOCKED`). |
| Preview | Shows the files the install will write before it writes them. |
| Failure | Steps already applied are undone in reverse order; anything that could not be undone is listed under **Left behind — delete these yourself**. |
| Installing again | An existing personality that matches, or a job with the same name, is skipped and reported, not duplicated. |
| Recipe changed meanwhile | `RECIPE_STALE`: re-read the recipe and install again. |

Every error code: [Error reference](../../troubleshooting/error-reference.md).

## Prerequisites {#prerequisites}

| Recipe | Credentials | Channel | Other |
|---|---|---|---|
| `morning-briefing` | A `web_search` key: Exa, Tavily or Brave Search | Telegram bot, set up on the recipe page | Optional `google-calendar` MCP server, added from the CLI |
| `obsidian-second-brain` | None | None | An absolute vault path ending in `/` |
| `link-archiver` | None | None; a Telegram bot can be bound later in **Communications** | None |
| `web-watchdog` | None | Telegram bot, set up on the recipe page | Playwright Chromium: `npx playwright install chromium` |
| `heartbeat` | None | None | A personality you created to attach to |

After a recipe that sets up a Telegram bot, start or restart `ethos gateway start`; a running gateway does not pick up a new bot. A job fires only while a long-running process (`ethos serve`, `ethos gateway start`, `ethos boot` or `ethos run-all`) is up at the scheduled time; `ethos chat` runs no scheduler.

## Recipe details {#details}

### morning-briefing {#morning-briefing}

Weather, headlines on your topics and open todos, plus today's calendar when Google Calendar is connected. Inputs: **Your city**, **Units** (`metric` default, or `imperial`), **News topics**, **Briefing time** (`20 6 * * *`), **Deliver to**. Missed runs are skipped. Task guide: [Daily briefing](../use-cases/daily-briefing.md).

### obsidian-second-brain {#obsidian-second-brain}

Answers from your vault, files notes in your format and distils each day into the daily note at night. Inputs: **Vault folder**, **Nightly consolidation time** (`30 23 * * *`). Create mode makes the vault Archivist's working directory; attach mode adds the vault to the chosen personality's read and write reach. Task guide: [Second brain](../use-cases/second-brain.md).

### link-archiver {#link-archiver}

Fetches, summarises, tags and files each link into `archive/YYYY/MM/<slug>.md` with an `archive/INDEX.md` line. Input: **Weekly digest time** (`0 9 * * 0`, Sunday 09:00). A digest missed while the gateway was down runs once on restart (`missedRunPolicy: run-once`). Task guide: [Second brain](../use-cases/second-brain.md).

### web-watchdog {#web-watchdog}

Scrapes each watched URL, compares it with saved state under `state/<target-id>.json` and reports only new or changed items. Inputs: **Check time** (`0 2 * * *`), **Deliver alerts to**. Missed runs are skipped. Task guide: [Monitor pages and prices](../use-cases/monitor-pages-and-prices.md).

### heartbeat {#heartbeat}

The chosen personality checks memory, recent sessions and open todos, and speaks only when something is worth raising. Input: **Check-in schedule** (`0 */3 * * *`). Occurrences outside 09:00–21:00 are skipped before any model call ([active hours](../how-to/schedule-tasks-with-cron/job-behavior.md#active-hours)). Output starting with `[SILENT]` is recorded but not delivered (`decideEscalation`, `extensions/cron/src/heartbeat.ts`).

## See also {#see-also}

- [Your first 30 minutes](../tutorials/first-30-minutes.md) — install the morning-briefing recipe end to end.
- [Use cases](../use-cases.md) — the jobs these recipes serve.
- [Schedule tasks with cron](../how-to/schedule-tasks-with-cron.md) — inspect and change the jobs a recipe created.
