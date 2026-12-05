---
title: "Team assistant in Slack or Telegram"
description: "Put an agent in your team's Slack or Telegram, then bind the bot to an Ethos team so multi-part requests become tasks on a shared kanban board."
kind: how-to
audience: user
time: "30 min"
updated: 2026-12-05
---

Your team already lives in Slack or Telegram. Put the agent there: anyone allowed can @mention it, it keeps what it knows from your private chats out of group rooms, and when a request is bigger than one answer, a coordinator splits it into tasks for specialist agents and tracks them on a board you can open in the browser.

## Task

Run an assistant in a shared Slack or Telegram room, then route that room to an Ethos team that delegates work through a kanban board.

## Result

A bot bound to a [team](../../getting-started/glossary.md#team) (a named set of personalities that share a kanban board and a supervisor process). Each message reaches the team's coordinator; a multi-part request becomes linked tasks on `board.db`, worked by the members and visible on the team's **Board** in the dashboard.

## Prereqs

- Ethos installed with a model connected ([Quickstart](../quickstart.md)).
- A Telegram bot token from @BotFather, or a Slack app with a bot token (`xoxb-…`), an app-level token (`xapp-…`) and a signing secret ([Slack adapter](../../platforms/slack.md)).

## Steps

### 1. Put one assistant in the room

Bind the bot to a single [personality](../../getting-started/glossary.md#personality) (a directory of files that decides the agent's tools, memory, and model) first, so you can check access before adding a team. For Telegram, `ethos gateway setup` walks you through the token and binding ([Deploy your first Telegram agent](../tutorials/first-deploy-telegram.md)). For Slack, follow the [Slack adapter](../../platforms/slack.md) page. Then:

```bash
ethos gateway start
```

```
✓ Telegram online (412ms)
Listening for messages. Press Ctrl+C to stop.
```

In a group or channel the bot answers when mentioned (`defaultChannelMode: mention_only`, the default). Who may talk to it is set by the channel filter. In a group it neither reads nor writes your `MEMORY.md` and `USER.md` (shared-audience rules in `packages/core/src/agent-loop/audience.ts`); [Group chat memory](../how-to/group-chat-memory.md) explains this and how to turn it back on for rooms you trust.

### 2. Create the team

Open the dashboard (`ethos serve`), click the scope switcher at the start of the breadcrumb and choose **New team**, which opens the `team-architect` wizard. To write the manifest by hand instead, follow [Run a team with a shared kanban board](../how-to/run-a-team-with-kanban.md), step 1. A team named `ops` is the example below.

### 3. Bind the bot to the team

Change the bot's binding in `~/.ethos/config.yaml` from a personality to the team:

```yaml
telegram.bots.0.bind.type: team
telegram.bots.0.bind.name: ops
```

For Slack, the same keys are `slack.apps.0.bind.type` and `slack.apps.0.bind.name`. Restart the gateway. It starts the team's supervisor for you:

```
✓ Telegram online — <bot-id> (318ms)
✓ Team supervisor — ops — started (pid 84231)
```

### 4. Delegate a job

Mention the bot with a request that has parts:

```text
@your-bot Prepare the Q3 vendor review: collect each vendor's renewal date,
summarise open support tickets per vendor, and draft a one-page recommendation.
```

The coordinator records a goal and one task per part on the board, and the dispatcher hands each ready task to its assignee. Ask `status?` in the same room for progress; the coordinator reads it from the board. Results do not arrive by themselves, so ask again later.

## Verify

```bash
ethos team status ops
```

```
ops   running   pid 84231   uptime 2m 14s
```

In the dashboard, switch the scope to `ops` and open **Board**: the goal and its tasks are listed with their assignees and status.

## Troubleshoot

| Symptom | Cause | Fix |
|---|---|---|
| The bot ignores messages in a channel | It replies only when mentioned, or the sender is not allowed by the channel filter | Mention it, and check the filter on the [Telegram](../../platforms/telegram.md) or [Slack](../../platforms/slack.md) page. |
| The gateway exits with code `78` at boot | `bind.name` names a team with no manifest | Match `bind.name` to the team's name. |
| `/personality` is refused in the room | Team-bound bots have a fixed identity | Expected. Bind a second bot to a personality if you need switching. |
| A task sits in `blocked` | Its worker stopped mid-task | Unblock it from the **Board** or ask the coordinator to re-queue it. |

More: [Connect a Telegram bot to a team](../how-to/connect-telegram-to-team.md), [Work with a team](../how-to/work-with-a-team.md), [Kanban tools reference](../../building/reference/kanban-tools.md).
