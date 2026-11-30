---
title: "Ask a running goal a question"
description: "Ask a goal that is running a question from the CLI or the web app, read its answer, and know why it sometimes stays unanswered."
kind: how-to
audience: user
slug: ask-a-running-goal
time: "3 min"
updated: 2026-11-29
---

## Task

Ask a goal that is mid-run a question ("where did you put the output?") without stopping it.

## Result

- The goal answers on its own next turn, from its own workspace, then carries on.
- The CLI prints the answer. The web app shows it beside the ask box.
- The turn that answers is charged to the goal, not to the chat you asked from.

## Prereqs

- A goal in status `running`, `judging` or `retrying`. See `/goals` for the list.
- Goal execution available in your session (`ethos chat`, `ethos serve` or the desktop app).

## Steps

### 1. Ask

In the CLI or TUI, quotes are optional:

```
/goal ask <goal-id> "where did you put the output?"
```

In the web app, type the question into the ask box under the goal's steer box (also on its **Sandbox** tab and its **Sandboxes** page entry when it has a workspace) and press **Ask**. The box is disabled, with the reason shown, when the goal is not running.

Under the hood this is one `GoalRunner.steer` call carrying a `[QUESTION q_…]` message, so it reaches the live attempt, or the next attempt's first message when the goal is between attempts.

### 2. Read the answer

The CLI waits up to 120 seconds, polling the goal's events, and prints the answer. If none arrives it prints:

```
No answer yet; `/goal status` to check later
```

The wait is fixed at 120 seconds (`GOAL_ASK_WAIT_MS` in `apps/ethos/src/lib/goal-slash.ts`); it is not a config key. The web app shows `unanswered` until the answer appears.

## Verify

Ask `/goal ask <goal-id> "say hello"`. The output ends with `Answer: hello`, or similar text.

## Troubleshoot

| Symptom | Cause | Fix |
|---|---|---|
| `Cannot ask goal <id>: it is not running.` | The goal is completed, cancelled, parked for clarification or interrupted. | Resume it with `/goal resume <id>`, or read its events instead. |
| `Question q_… is still unanswered` | A goal holds one unanswered question at a time, until the attempt it reached ends (`questionExpired`, `extensions/goal-runner/src/ask.ts`). | Wait for the answer or the next attempt, then ask again. |
| `No answer yet` | The answer is a model reply asked to start with `ANSWER q_…:`; the goal may ignore it, or it parked on `maxCostUsd` first. | Check the goal's status, then ask again after it answers or is resumed. |
