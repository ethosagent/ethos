---
title: "Daily briefing"
description: "Get weather, headlines, open todos and optionally today's calendar in Telegram every morning, using the morning-briefing recipe and a cron job."
kind: how-to
audience: user
time: "20 min"
updated: 2026-12-05
---

One message in your chat before you wake up: the weather, the headlines on topics you chose, your open todos and, if you connect it, today's calendar. You never have to ask for it.

## Task

Get a morning digest delivered to Telegram on a schedule, with your calendar in it.

## Result

The **Briefer** [personality](../../getting-started/glossary.md#personality) (a directory of files that decides the agent's tools, memory, and model) runs every morning at the time you set and sends one digest to your Telegram chat. With Google Calendar connected, the digest gains a section for today's events.

## Prereqs

- Ethos installed, a model connected and `ethos serve` running ([Your first 30 minutes](../tutorials/first-30-minutes.md), steps 1–3).
- A web search API key (Exa, Tavily or Brave Search) and a Telegram account.
- For the calendar section: a Google Cloud OAuth client JSON file. The Google Calendar MCP server is a community server, not one Google publishes.

## Steps

### 1. Install the morning-briefing recipe

In the dashboard, open **Recipes** → **Morning briefing** → **Set up Briefer**. Enter your city, units, news topics and a **Briefing time** as a cron expression (`0 7 * * 1-5` is 07:00 on weekdays). Set up **Deliver to** with a @BotFather token, then click **Create Briefer and its … job**. [Your first 30 minutes](../tutorials/first-30-minutes.md#4-install-the-morning-briefing-recipe) walks through each field.

### 2. Start the gateway

```bash
ethos gateway start
```

```
✓ Telegram online (412ms)
Listening for messages. Press Ctrl+C to stop.
```

The gateway delivers the job's output to Telegram. Restart it if it was already running, so it picks up the new bot. To keep it running across reboots, see [Deploy in production](../how-to/deploy-in-production.md).

### 3. Add your calendar (optional)

Briefer already lists `google-calendar` among its MCP servers. Register the server with your OAuth client file:

```bash
ethos mcp add google-calendar --preset google-calendar --env GOOGLE_OAUTH_CREDENTIALS=<path-to-oauth-client.json>
```

```
Added MCP server 'google-calendar' to ~/.ethos/mcp.json
  GOOGLE_OAUTH_CREDENTIALS stored as secret 'mcp/google-calendar/env/GOOGLE_OAUTH_CREDENTIALS' — mcp.json holds only the reference.
```

Stdio servers like this one are added from the CLI only. Restart the gateway. On first use the server opens a one-time Google consent page in a browser. Without a calendar, Briefer leaves that section out and says nothing about it.

### 4. Tell Briefer what you care about

Open chat with Briefer in the dashboard and set preferences in plain words:

```text
Add "renew passport" to my todos. Drop sports from my news topics.
```

Briefer stores them with its memory and todo tools, and the next briefing uses them.

## Verify

```bash
ethos cron list --personality briefer
```

```
  morning briefing (morning-briefing) — ▶ active
    Schedule    : 0 7 * * 1-5
    Personality : briefer
```

Run it once to read the output now: `ethos cron run morning-briefing`. The CLI run prints to the terminal; the scheduled run goes to Telegram.

## Troubleshoot

| Symptom | Cause | Fix |
|---|---|---|
| The install button stays disabled | A **Needs you** row is unanswered, most often the web search key | Fill every row on the **Needs you** step. |
| No message arrived at the scheduled time | No gateway was running then, or it started before the bot existed | Keep `ethos gateway start` running; restart it after installing. |
| The news section is empty | The web search provider key is missing or wrong | Replace the key in the secrets vault, then run the job again. |
| The time is off by hours | Schedules run on the server's local clock | Write the cron expression in the server's timezone. |

More: [Schedule tasks with cron](../how-to/schedule-tasks-with-cron.md), [Recipes reference](../reference/recipes.md#morning-briefing), [Set up MCP for a personality](../how-to/set-up-mcp-for-a-personality.md).
