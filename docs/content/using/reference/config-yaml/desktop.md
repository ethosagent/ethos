---
title: "config.yaml: desktop keys"
description: "config.yaml desktop.* keys for the computer-use desktop."
kind: reference
audience: user
updated: 2026-11-28
---

## Synopsis {#synopsis}

Keys for the computer-use desktop. Part of the [config.yaml reference](../config-yaml.md). Execution, display, retention and notification keys are in [config.yaml: execution, display, retention and notifications](runtime-and-retention.md).

## desktop.\* {#desktop}

Type: dotted group · Default: `desktop.enabled: false`, so no `desktop_*` tool exists

The computer-use desktop: a Linux desktop in a Docker container that a personality sees through screenshots and drives with clicks and keys. The group is beta. Setup, the safety model and limits: [Give an agent a desktop](../../how-to/give-an-agent-a-desktop.md). Every malformed value, unknown `desktop.*` key and cross-key violation is a config error that leaves the whole group off, so a typo never silently runs a sandbox with other settings.

| Field | Type | Default | Description |
|---|---|---|---|
| `desktop.enabled` | boolean | `false` | Registers the `desktop_*` tools. Needs Docker and `desktop.image`. |
| `desktop.image` | string | unset | Digest-pinned image, `<image>@sha256:<64 hex digits>`. Required when enabled. `ethos desktop build-image` prints it. An unpinned ref is a config error. |
| `desktop.variant` | `base` \| `office` | `base` | Image variant the tools expect. `office` adds an office suite. |
| `desktop.native` | `auto` \| `off` | `off` | Use the provider's native computer-use toolset where one exists. `off` always uses the generic `desktop_*` tools. |
| `desktop.network` | `none` \| `proxy` | `none` | `none` gives the container no network. `proxy` tunnels HTTP and HTTPS (ports 80 and 443) through Ethos, which allows only the hosts in the personality's `safety.network.allow`; with no allow list the desktop gets no network. |
| `desktop.resolution.width` | integer | `1280` | Screen width in pixels, 640 to 1920. |
| `desktop.resolution.height` | integer | `800` | Screen height in pixels, 480 to 1080. |
| `desktop.limits.memoryMb` | integer | `2048` | Container memory cap in MB, 256 to 262144. |
| `desktop.limits.cpus` | number | `2` | Container CPU cap, 0.25 to 128. |
| `desktop.limits.shmMb` | integer | `512` | Shared memory in MB, 64 to 65536. Browsers need it. |
| `desktop.limits.pids` | integer | `512` | Process cap, 32 to 65536. |
| `desktop.idleTimeoutMin` | integer | `20` | Minutes without use before the container stops, 1 to 1440. |
| `desktop.maxStepsPerRun` | integer | `80` | Agent actions allowed in one run, 1 to 1000. The next call fails with a budget message. |
| `desktop.maxRunMinutes` | integer | `30` | Minutes a run may spend on the desktop, 1 to 1440. |
| `desktop.settle.pollMs` | integer | `100` | How often the screen is compared while waiting for it to stop changing, 20 to 1000. Must not exceed `settle.maxMs`. |
| `desktop.settle.maxMs` | integer | `2000` | Longest wait for the screen to settle after an action, 100 to 10000. |
| `desktop.context.keepScreenshots` | integer | `3` | Screenshots kept in the model's context once the ceiling is reached, 1 to 50. Must be below `context.ceiling`. |
| `desktop.context.ceiling` | integer | `6` | Screenshots allowed in context before older ones are dropped, 2 to 100. |
| `desktop.takeover.waitMs` | integer (ms) | `600000` | How long an agent call waits while a person controls the desktop, 1000 to 86400000. |
| `desktop.recording.frames` | boolean | `true` | Write one PNG per step so `ethos desktop replay` and the web transcript can show it. |
| `desktop.recording.video` | boolean | `false` | Accepted, but no video recorder exists yet. Setting it has no effect. |
| `desktop.recording.retainDays` | integer | `14` | Days recorded frames are kept, 1 to 3650. |

```yaml
desktop.enabled: true
desktop.image: 127.0.0.1:41873/ethos-desktop@sha256:0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c4b5a69788796a5b4c3d2e1f0
desktop.network: none
desktop.maxStepsPerRun: 80
```

Notes:

- Frames show whatever was on screen, including text the agent typed. `desktop.recording.retainDays` bounds how long they stay.
- The same keys appear in Settings, Execution, desktop.
- Source: `buildDesktop` and `DESKTOP_DEFAULTS` in [packages/config/src/builders/desktop.ts](https://github.com/ethosagent/ethos/blob/main/packages/config/src/builders/desktop.ts).

## See also {#see-also}

- [config.yaml reference](../config-yaml.md): the index of every section and its page.
- [Give an agent a desktop](../../how-to/give-an-agent-a-desktop.md)
