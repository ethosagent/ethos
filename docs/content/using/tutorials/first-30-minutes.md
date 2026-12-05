---
title: "Your first 30 minutes"
description: "Install Ethos, connect a model, install the morning-briefing recipe and get the briefing delivered to Telegram at 8am every day."
kind: tutorial
audience: user
slug: first-30-minutes
time: "30 min"
updated: 2026-12-05
---

In thirty minutes you go from nothing installed to an agent that works while you sleep: every morning at 8am it reads the weather, the news on topics you pick and your open todos, and sends you one short digest on Telegram. You set it up once; after that it runs by itself.

The path uses a **recipe** (a ready-made bundle that creates an agent, its schedule and its delivery in one install) so you write no config files by hand.

## Goal

By the end you have:

- `ethos` installed and talking to one model.
- A new [personality](../../getting-started/glossary.md#personality) (a directory of files that decides the agent's tools, memory, and model) called **Briefer**, created by the morning-briefing [recipe](../../getting-started/glossary.md#recipe).
- A scheduled job that runs Briefer at 08:00 and delivers the result to your Telegram chat.

## Prereqs

- macOS or Linux (Windows: install with [Install on Windows](../how-to/install-on-windows.md), then continue at step 2).
- An API key for a model provider, for example Anthropic.
- An API key for one web search provider: Exa, Tavily or Brave Search. The briefing's news section needs it.
- A Telegram account, to create a bot with @BotFather.

## 1. Install Ethos

```bash
curl -fsSL https://ethosagent.ai/install.sh | bash
ethos --version
```

```
@ethosagent/cli 1.0.1
```

The number changes per release. If `ethos: command not found`, follow the `PATH` fix in the [Quickstart](../quickstart.md#1-install).

## 2. Connect a model

```bash
ethos setup
```

Pick a provider, a model and paste your API key. Accept `researcher` as the default personality. When the wizard offers to start chat, send `say hello`. A streamed reply means the model works. Type `/exit` to leave chat.

The [Quickstart](../quickstart.md) explains each wizard prompt if one is unclear.

## 3. Open the web dashboard

Recipes install from the web dashboard. Start it in its own terminal and leave it running:

```bash
ethos serve
```

```
ethos web UI listening on http://localhost:3000
  open: http://localhost:3000/auth/exchange?t=<token>
```

Open the `open:` URL in your browser. It signs you in.

## 4. Install the morning-briefing recipe

1. Click **Recipes** in the sidebar, then **Morning briefing**.
2. Read **What it does**, then click **Set up Briefer**.
3. On the **Needs you** step, fill in:

| Field | What to enter |
|---|---|
| Your city | The city for the weather line. |
| Units | `metric` or `imperial`. |
| News topics | Comma-separated topics, for example `AI, climate, football`. |
| Briefing time | `0 8 * * *` (08:00 every day, on this machine's clock). |
| Web search API key | Choose a provider, then pick or add its key. |
| Deliver to | See below. |

For **Deliver to**:

1. Open Telegram, message @BotFather, send `/newbot` and follow the prompts.
2. Paste the token it replies with into **1 — Paste the token @BotFather gave you**.
3. Send your new bot any message in Telegram.
4. Click **Check for your message**, then pick your chat from the list.

Click **Review what gets created**. The **Preview** step shows, under **What gets written**, the files the install will write. Click **Create Briefer and its 8:00am job**.

The **Working** step lists what was applied:

```
Wrote the agent
Created the bot and bound it to the agent
Scheduled the job
```

Leave the recipe's optional Google Calendar step for later — [Daily briefing](../use-cases/daily-briefing.md) covers it.

## 5. Start the gateway

The [gateway](../../getting-started/glossary.md#gateway) (the long-running process that connects Ethos to chat platforms) delivers the briefing to Telegram. A gateway that was already running does not pick up a bot created after it started, so start or restart it now. In a second terminal:

```bash
ethos gateway start
```

```
ethos gateway  starting...
Cron scheduler running (checks every 60s)
✓ Telegram online (412ms)
Listening for messages. Press Ctrl+C to stop.
```

Keep both terminals open. A job fires only while a process with a scheduler is running at the scheduled time; a laptop that sleeps at 08:00 misses that day's briefing.

## 6. Confirm the job

In a third terminal:

```bash
ethos cron list
```

```
Cron jobs:

  morning briefing (morning-briefing) — ▶ active
    Schedule    : 0 8 * * *
    Personality : briefer
    Next run    : <tomorrow, 08:00>
    Last run    : never
    Prompt      : Assemble my morning briefing — today's weather for my saved city, 5 news headlin…
```

## Try it

Run the job now to read the briefing without waiting for 08:00:

```bash
ethos cron run morning-briefing
```

```
Running job "morning-briefing"...

<the briefing: weather, headlines, todos>
```

A run from the CLI prints the briefing in the terminal only. To see it arrive on Telegram, move the schedule to two minutes from now (for 14:05, use `7 14 * * *`), wait for it, then set it back:

```bash
ethos cron update morning-briefing --schedule "7 14 * * *"
ethos cron update morning-briefing --schedule "0 8 * * *"
```

```
✓ Updated "morning briefing" (morning-briefing)
Next run: <the time you set>
```

Now make one mistake on purpose. Run a job id that does not exist:

```bash
ethos cron run morning-brief
```

```
Running job "morning-brief"...
Job not found: morning-brief
```

`ethos cron run` takes the job **id** in parentheses in `ethos cron list`, not its name. When a command says a job is not found, copy the id from that list.

## What you learned

- `ethos setup` connects a model; `ethos serve` opens the web dashboard.
- A recipe creates a personality, a scheduled job and a Telegram bot in one install, and shows what it will write before it writes it.
- `ethos gateway start` delivers scheduled output to chat platforms, and must be running at the scheduled time.
- `ethos cron list`, `ethos cron run <id>` and `ethos cron update <id> --schedule` inspect, test and reschedule a job.

## Next step

- Keep it running after you close the laptop: [Deploy in production](../how-to/deploy-in-production.md) runs the gateway and dashboard under one supervisor on an always-on machine.
- Pick your next job from [Use cases](../use-cases.md): research reports, page monitoring, a second brain, your work tools in chat, a team assistant.
- See every shipped recipe and what it needs in the [Recipes reference](../reference/recipes.md).
