---
title: "Your work tools in chat"
description: "Connect an issue tracker, docs workspace or calendar to one personality over MCP, ask it questions in chat, and schedule a weekly summary."
kind: how-to
audience: user
time: "20 min"
updated: 2026-12-05
---

Ask "what's blocked in the current cycle?" or "summarise the design doc I edited yesterday" in the same chat where you talk to your agent, instead of opening three tabs. Then let it send you that summary every Monday without asking.

## Task

Connect a work tool to one personality over MCP (Model Context Protocol, the standard way to plug an external service's tools into an agent) and schedule a weekly summary from it.

## Result

A personality called `work` can call the connected service's tools, holds its own sign-in for that service, and posts a summary into your chat every week.

## Prereqs

- Ethos installed with a model connected ([Quickstart](../quickstart.md)).
- An account with the service you connect. The catalog includes remote servers for issue trackers and docs workspaces (Linear, Notion, Asana, Sentry) and a Google Calendar server you run locally.
- For the weekly summary: `ethos serve` or `ethos gateway start` running, since only a long-running process fires scheduled jobs.

## Steps

### 1. Create a personality for work

```bash
ethos personality create work --from researcher
```

```
Created personality "work" from "researcher"
Test: ethos chat --personality work
```

A separate [personality](../../getting-started/glossary.md#personality) (a directory of files that decides the agent's tools, memory, and model) keeps work tools out of your other agents. The sign-in from step 2 is stored under `~/.ethos/personalities/work/mcp/linear/`, and each personality that needs the service signs in on its own.

### 2. Add the server and sign in

List what the catalog ships, then add one. Linear is the example; the same steps work for `notion`, `asana` or `sentry`:

```bash
ethos catalog show linear
```

```
Install it:
  ethos catalog install linear

Or by hand:
  ethos mcp add linear --url https://mcp.linear.app/mcp

Grant it to a personality:
  ethos personality mcp <personality-id> --attach linear
```

Run the install line, then sign in for `work`:

```bash
ethos catalog install linear
ethos mcp login linear --personality work
```

A browser opens for the service's consent screen. On a headless machine, add `--device` or `--paste` ([Set up MCP for a personality](../how-to/set-up-mcp-for-a-personality.md#sign-in-on-a-headless-machine)). `ethos catalog list --kind mcp` lists every server.

### 3. Attach it and ask

```bash
ethos personality mcp work --attach linear
```

```
✓ Attached MCP server "linear" to work
```

```bash
ethos chat --personality work
```

```text
What's blocked in my team's current cycle, and who owns each item?
```

The agent answers by calling the server's tools, which appear as `mcp__linear__<tool>`.

### 4. Schedule a weekly summary

Add `cron` to `~/.ethos/personalities/work/toolset.yaml`. Then, in the chat where you want the summary (the web dashboard, or a Telegram or Slack bot bound to `work`), ask:

```text
Every Monday at 9am, summarise last week's closed and still-open issues
in my team, grouped by project.
```

The agent calls `cron` with `schedule: "0 9 * * 1"`. Output goes to the chat the job was created from ([delivery rules](../how-to/schedule-tasks-with-cron/job-behavior.md#delivery)). Create the job from a long-running process's chat, not `ethos chat`, which wires no scheduler.

## Verify

```bash
ethos personality show work
ethos cron list --personality work
```

The character sheet lists `linear` under MCP servers, and the cron list shows your weekly job with its next run.

## Troubleshoot

| Symptom | Cause | Fix |
|---|---|---|
| The agent says it has no Linear tools | The server is not attached, or `work` has no token | Run steps 2 and 3 again for `work`. |
| `not_available: cron tool requires a scheduler` | The job was requested in `ethos chat` | Ask from the web dashboard or a gateway-bound chat. |
| Sign-in falls back from `--device` to paste | The server does not offer device sign-in | Finish with `--paste`. |

More: [MCP config reference](../reference/mcp-config.md), [Set up MCP for a personality](../how-to/set-up-mcp-for-a-personality.md) (web and bearer-token paths), [Least-privilege tokens for work tools](../../security/least-privilege-tokens/work-tools.md).
