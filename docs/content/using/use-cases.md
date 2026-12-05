---
title: "Use cases"
description: "Jobs to hand to Ethos, each with a short path to a working setup: briefings, research reports, monitoring, a second brain, work tools, a team assistant."
kind: reference
audience: user
slug: use-cases
updated: 2026-12-05
---

## Synopsis {#synopsis}

Pages organised by the job you want done, not by feature. Each page is three to five steps and links to the how-to and reference pages that hold the detail. New to Ethos? Start with [Your first 30 minutes](tutorials/first-30-minutes.md), which sets up the daily briefing end to end.

## Use cases {#use-cases}

| Job | Page | What it builds on | Needs |
|---|---|---|---|
| Get a digest in your chat every morning | [Daily briefing](use-cases/daily-briefing.md) | morning-briefing recipe, cron, optional Google Calendar MCP server | Web search API key, Telegram bot |
| Research a topic and get a PDF report | [Research and reports](use-cases/research-and-reports.md) | Web tools, `render_pdf`, the Documents page | Web search API key, Playwright Chromium |
| Hear about it when a page or price changes | [Monitor pages and prices](use-cases/monitor-pages-and-prices.md) | web-watchdog recipe, watchers, cron | Telegram bot; Playwright Chromium for the recipe |
| Keep notes and links your agent can answer from | [Second brain](use-cases/second-brain.md) | obsidian-second-brain and link-archiver recipes, memory | An Obsidian vault folder (optional) |
| Ask your issue tracker, docs or calendar from chat | [Your work tools in chat](use-cases/work-tools-in-chat.md) | MCP servers per personality, cron | An account with the tool you connect |
| Put an assistant or a whole team in Slack or Telegram | [Team assistant](use-cases/team-assistant.md) | Channel bots, teams, the kanban board | A Slack app or Telegram bot |

## What every use case assumes {#assumes}

| Assumption | Why | Where it is set up |
|---|---|---|
| A model is connected | Every page runs agent turns | `ethos setup` ([Quickstart](quickstart.md)) |
| The web dashboard is reachable | Recipes, Documents, Memory and the team Board are dashboard pages | `ethos serve` ([Use the web dashboard](how-to/use-web-dashboard.md)) |
| A long-running process is up at schedule time | Scheduled jobs and watchers fire only in `ethos serve`, `ethos gateway start`, `ethos boot` or `ethos run-all`; `ethos chat` runs no scheduler | [Deploy in production](how-to/deploy-in-production.md) |
| The gateway runs for chat delivery | Output sent to Telegram or Slack goes through the gateway | `ethos gateway start` ([Gateway and serve commands](reference/cli/gateway-and-serve.md)) |

## Where the parts are documented {#parts}

| Part | Reference | Task guide |
|---|---|---|
| Recipes | [Recipes reference](reference/recipes.md) | [Your first 30 minutes](tutorials/first-30-minutes.md) |
| Scheduled jobs | [Cron tools reference](../building/reference/cron-tools.md) | [Schedule tasks with cron](how-to/schedule-tasks-with-cron.md) |
| MCP servers | [MCP config reference](reference/mcp-config.md) | [Set up MCP for a personality](how-to/set-up-mcp-for-a-personality.md) |
| Channels | [Telegram](../platforms/telegram.md), [Slack](../platforms/slack.md) | [Deploy your first Telegram agent](tutorials/first-deploy-telegram.md) |
| Teams | [Kanban tools reference](../building/reference/kanban-tools.md) | [Run a team with a shared kanban board](how-to/run-a-team-with-kanban.md) |

## See also {#see-also}

- [Your first 30 minutes](tutorials/first-30-minutes.md) — install to a scheduled briefing on Telegram.
- [Built-in personalities](explanation/built-in-personalities.md) — what `researcher`, `engineer` and `reviewer` each do.
- [Use the web dashboard](how-to/use-web-dashboard.md) — where recipes, cron jobs, documents and memory live in the browser.
