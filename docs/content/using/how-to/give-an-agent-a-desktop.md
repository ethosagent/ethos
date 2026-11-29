---
title: Give an agent a desktop
description: Run a Linux desktop in a container that a personality sees and drives, with approval gates, a live view and take-over in the web app. Beta.
kind: how-to
audience: user
slug: give-an-agent-a-desktop
time: 15 min
updated: 2026-11-28
---

Some programs have no API: a spreadsheet app, a legacy form, a desktop-only tool. A personality can use them the way you do, through a screen. Ethos starts a Linux desktop in a Docker container, the agent sees it as screenshots and clicks and types, and you can watch, take over and hand back from the [web app](use-web-dashboard.md). This feature is beta.

## Task

Give a [personality](../../getting-started/glossary.md#personality) (a directory of files that decides the agent's tools, memory and model) its own desktop, and keep it safe.

## Result

The personality can open programs on a container desktop, ask you before consequential clicks, and you can watch the screen live. Nothing on your own machine is reachable from it.

## Prereqs

- Docker running on this machine (`docker info` succeeds).
- A model that reads images. Screenshots are sent as images; a text-only model cannot use the desktop.
- About 1 GB of disk for the first image build.

## 1. Build the image

```
ethos desktop build-image
```

```text
Building desktopd and the base image (first build downloads about 1 GB)...
Built. Add this to ~/.ethos/config.yaml:

desktop.enabled: true
desktop.image: 127.0.0.1:41873/ethos-desktop@sha256:<64-hex-digits>
```

Pass `--variant office` to add LibreOffice Calc and Writer. The command also prints `desktop.variant: office` for that variant. The image stays in your local Docker store and runs without pulling.

## 2. Turn it on

Add the printed lines to `~/.ethos/config.yaml`. Config is flat dotted keys; a nested `desktop:` block is ignored.

```yaml
desktop.enabled: true
desktop.image: 127.0.0.1:41873/ethos-desktop@sha256:<64-hex-digits>
```

Or open Settings, Execution, desktop in the web app and set the same keys there. The other keys (resolution, limits, step budget, recording retention) and their defaults are in the [config.yaml reference](../reference/config-yaml/desktop.md#desktop). A malformed value or an unpinned image is a config error that keeps the whole group off.

## 3. Opt a personality in

Desktop tools exist only for personalities that list them. Add them to the personality's `toolset.yaml`:

```yaml
- desktop_screenshot
- desktop_click
- desktop_type
- desktop_key
- desktop_zoom
- desktop_scroll
- desktop_drag
- desktop_move
- desktop_wait
- desktop_request_takeover
```

Add `desktop_put_file` and `desktop_get_file` to move files between the personality's storage and the desktop's `Inbox` and `Outbox` folders.

The bundled `desktop-operator` skill (`skills/computer-use/desktop-operator/SKILL.md`) teaches the loop: look, locate, act with an honest effect, read the new frame, confirm. It lists no default personalities. Copy it into `~/.ethos/personalities/<personality-id>/skills/` so the personality always loads it.

## 4. Choose the network and approval posture

| Setting | Meaning | Use when |
|---|---|---|
| `desktop.network: none` and `safety.approvalMode: manual` (Recommended) | The container has no network. Risky clicks ask you first. | Always, until you need the web. |
| `desktop.network: proxy` | The container reaches only hosts in the personality's `safety.network.allow` list, on ports 80 and 443, through an Ethos tunnel. A personality with no allow list gets no network. Private ranges and cloud-metadata hosts stay blocked. | The task needs a website. List the hosts in `safety.network.allow`. |
| `safety.approvalMode: smart` | A reviewer model decides routine approvals. | You trust it for this personality. |

Do not use `approvalMode: off` with a desktop. In `ethos chat` it auto-approves flagged calls, including sends and payments.

## 5. Watch, take over and hand back

Start a chat in the web app and ask for a desktop task. A Desktop section appears in the right drawer with a thumbnail. Open it to see the live screen.

- **Take over** gives you the mouse and keyboard. The agent waits, up to `desktop.takeover.waitMs`, and re-reads the screen afterwards. Only one person can drive at a time; a second tab is refused.
- **Hand back** returns control to the agent.
- When the agent is stuck on a login, a CAPTCHA or a two-factor prompt, it calls `desktop_request_takeover` and a card in the chat asks you to open the desktop.

## 6. Replay and clean up

Each step is recorded with a frame for 14 days by default.

```
ethos desktop ls
ethos desktop replay <session-id>
ethos desktop stop <session-id>
ethos desktop prune --older-than 14d
```

`ls` lists recorded desktop sessions and whether each container runs, `replay` prints the recorded steps, `stop` stops one container, and `prune` deletes recordings older than the age. The container also stops after `desktop.idleTimeoutMin` idle minutes.

To measure a model on desktop tasks, run `ethos eval desktop`.

## How it stays safe

| Property | How |
|---|---|
| No network, no mounts, no published ports | The container runs with `--network none`, no `-v`, no `-p`, all capabilities dropped. Files move only over the desktop daemon. |
| Consequential actions ask first | Clicks on words like Send, Pay, Delete or Install, a commit key in a Checkout or Compose window, and any action declared as send, pay, delete, install or irreversible go through your approval gate. |
| Injection in on-screen text | The screen text is read with OCR (optical character recognition), wrapped as untrusted and scanned. A hit puts the run in guarded mode, where every action that changes something asks for approval. |
| Bounded runs | 80 actions and 30 minutes per run by default. Old screenshots drop out of the model's context. |

Each guarantee and the test that pins it: [tools-desktop GUARANTEES](https://github.com/ethosagent/ethos/blob/main/extensions/tools-desktop/GUARANTEES.md).

## Limits

- The approval check is a heuristic. Icon-only buttons, non-English interfaces and tiny text can slip past it. `network: none` plus `manual` approval is the backstop.
- OCR misses stylised, rotated and light-on-light text, so it does not catch every injection attempt.
- Frames show what was on screen, including text the agent typed. Typed text is redacted in the step record, not in the PNG. Lower `desktop.recording.retainDays` for sensitive work.
- A take-over is recorded as frames at take-over and hand-back, not action by action.
- A running agent action can still land for up to 5 seconds after you take over.
- Provider-native computer-use toolsets (`desktop.native`) are off by default and do not carry the declared effect, so approval relies on the screen check.

## Verify

1. Run `ethos desktop ls` while a desktop task runs.

   ```text
   session           state    runs  steps  last activity
   <session-id>      running  1     4      12s ago
   ```

2. Ask the personality to open the terminal from the desktop right-click menu (the first entry, "Web browser (Chromium)", opens Chromium) and type `echo hello`. The chat shows a screenshot after each step.
3. Ask it to click a button labelled Send. An approval prompt appears with a reason such as `desktop_click target reads 'Send'`.

## Troubleshoot

| Symptom | Fix |
|---|---|
| Config error naming `desktop.image` | Use the full `<image>@sha256:<64 hex digits>` ref that `build-image` printed. |
| The personality has no `desktop_*` tools | Set `desktop.enabled: true` and list the tools in `toolset.yaml`. Restart the process. |
| Tools fail with a Docker error | Start Docker. Run `docker info`. |
| `step budget exhausted` | Raise `desktop.maxStepsPerRun`, or split the task. |
| No Desktop section in the drawer | The session has not used the desktop yet. Send a desktop task first. |

## See also

- [config.yaml: desktop keys](../reference/config-yaml/desktop.md#desktop)
- [Set up approval gates](set-up-approval-gates.md)
- [Use the web dashboard](use-web-dashboard.md)
