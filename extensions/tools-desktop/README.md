# @ethosagent/tools-desktop

Give a personality its own Linux desktop in a container (plan 08, "Desktop computer use"). The agent
sees the screen as a screenshot plus OCR text, clicks and types through `desktop_*` tools, and a
person can watch, take over and hand back from the web app. The feature is beta.

The container has no network, no host mounts and no published ports by default. Anything that could
send, pay, delete or install stops for approval. Every screen the agent reads is scanned for prompt
injection. Setup and the user-facing guide: `docs/content/using/how-to/give-an-agent-a-desktop.md`.

## Parts

| Part | Where |
|---|---|
| Container image (Xvfb, Openbox, two x11vnc servers, xdotool, scrot, tesseract) | `image/Dockerfile`, `image/desktop-init.sh` |
| `desktopd`, the in-container daemon, bundled to `dist/desktopd.js` | `src/daemon/`, protocol in `PROTOCOL.md` |
| `DockerDesktopHost` (`docker run` with the D6 flags, `docker exec -i` channels) | `src/host/docker-host.ts` |
| `DesktopSessionManager` (container, lock, step budget, risk probe, egress relay) | `src/manager.ts`, `src/input-lock.ts`, `src/egress.ts` |
| The `desktop_*` tools: screenshot, click, move, drag, scroll, type, key, wait, zoom, put_file, get_file, request_takeover | `src/tools/`, descriptions in `src/descriptions.ts` |
| Risk classifier for the approval gate | `src/risk.ts`, `src/risk-lexicon.ts` |
| OCR text shaping and the layer-2 injection scan | `src/screen-text.ts` |
| Step recorder: rows through a step store, PNG frames through `Storage`, redaction | `src/recorder.ts` |
| Live view registry (lock state and frames for web-api) | `src/view-registry.ts` |
| Anthropic native toolset mapping (`desktop.native`) | `src/native-map.ts` |

Every screen tool returns the status line, the OCR text (at most 6000 characters, marked
`[screen text via OCR; may be incomplete]`) and `[screenshot: desktop step N]`, with the PNG in
`ToolResult.images` and `structured._uiType: 'desktop_frame'`. Pinned by `src/__tests__/tools.test.ts`.
No tool starts an application: an agent right-clicks the empty desktop, opens the terminal from the
Openbox menu and types the program name (see the `computer-use/desktop-operator` skill in
`skills/computer-use/desktop-operator/SKILL.md`).

## Build the image

```
ethos desktop build-image [--variant base|office|eval]
```

The command bundles desktopd, runs `docker build --target <variant>`, pushes the image to a
throwaway registry on 127.0.0.1 to obtain a manifest digest, pulls it back by digest and prints a
`desktop.image` ref of the form `127.0.0.1:<port>/ethos-desktop@sha256:...`. The registry is removed;
the image stays in the local Docker store and runs with `--pull=never`. The `eval` variant is for
`ethos eval desktop`; the config accepts `base` and `office` for `desktop.variant`.

## Set it up

Add the printed lines to `~/.ethos/config.yaml`. Config is flat dotted keys; a nested `desktop:` block
is ignored.

```yaml
desktop.enabled: true
desktop.image: 127.0.0.1:41873/ethos-desktop@sha256:<64-hex-digits>
```

Then list the `desktop_*` tools in the personality's `toolset.yaml`. Every key, its default and its
bounds are in `docs/content/using/reference/config-yaml/runtime-and-retention.md` (section
`desktop.*`) and are parsed by `buildDesktop` in `packages/config/src/builders/desktop.ts`. The same
keys are in Settings, Execution, desktop.

## Guarantees and enforcers

Each guarantee names the code that enforces it and the test that pins it (AGENTS.md rule 12).

| Guarantee | Enforcer | Pinned by |
|---|---|---|
| One input owner at a time: agent, one human, or idle. A person's take-over waits for the in-flight agent op, and agent calls wait out the person | `createInputLock` in `src/input-lock.ts`, held by `DesktopSessionManager` in `src/manager.ts` | `src/__tests__/input-lock.test.ts`, `src/__tests__/manager.test.ts` |
| View-only viewers cannot send input | x11vnc `-viewonly` on :5900 in `image/desktop-init.sh`; the web lane connects :5901 only for the lock holder (`apps/web-api/src/desktop/vnc-socket.ts`) | probed in `src/__tests__/it/docker-host.it.test.ts`; lane in `apps/web-api/src/desktop/__tests__/vnc-socket.test.ts`, `apps/web-api/src/__tests__/routes/desktop-rpc.test.ts` |
| Risky actions stop for approval (best effort, see Limitations). The approval hook judges a whole tool batch before any call runs, so the screen rules are run again under the agent lock right before each click, drag, type and key; a call that was not approved for what the screen now shows is refused with a request to re-issue it alone | `createDesktopRiskClassifier` in `src/risk.ts` (declared `effect`, OCR lexicon in `src/risk-lexicon.ts`, commit-key window check, guarded session); the re-check is `createDesktopScreenCheck` called by `refuseIfScreenTurnedRisky` in `src/tools/common.ts`. It reaches the gate through the `riskClassifiers` option of `createDangerPredicate` in `packages/wiring/src/danger-predicate.ts`, registered by `registerRiskClassifiers` in `packages/wiring/src/approval-seams.ts` and called from `packages/wiring/src/compose-tools.ts` | `src/__tests__/risk.test.ts`, `src/__tests__/risk-lexicon.test.ts`, `src/__tests__/denied-approval.test.ts`, the DSK-001 cases in `src/__tests__/tools.test.ts`, the "riskClassifiers seam" cases in `packages/wiring/src/__tests__/danger-predicate.test.ts`, `packages/wiring/src/__tests__/approval-seams.test.ts` |
| No network by default | `buildDesktopRunArgs` in `src/host/docker-host.ts` always emits `--network none`, also in proxy mode | `src/__tests__/docker-host.test.ts` (exact argv); `docker inspect` in `src/__tests__/it/docker-host.it.test.ts` |
| No host mounts, no published ports | The same function emits no `-v` and no `-p`. Files cross only over desktopd (`file_put`, `file_get`) | the same two tests |
| The image is digest-pinned | `buildDesktopRunArgs` throws on a ref without `@sha256:`; `buildDesktop` refuses it at config load | `src/__tests__/docker-host.test.ts`, `packages/config/src/__tests__/config-desktop.test.ts` |
| Capabilities dropped, no privilege gain, resource caps | `--cap-drop ALL`, `--security-opt no-new-privileges`, memory, CPU, shm and pids flags in `buildDesktopRunArgs` | `src/__tests__/docker-host.test.ts` |
| Proxy mode reaches only hosts the personality's `safety.network.allow` lists, and only ports 80 and 443; a personality with no allow list, or an unknown one, gets no egress (fail closed); private ranges and cloud-metadata hosts (IPv4-mapped and NAT64 spellings included) are always refused; DNS rebinding is checked; an upstream that stops draining is closed at 1 MiB buffered | `policyFor` in `packages/wiring/src/compose-desktop.ts` (deny-all without an allow list); `decideProxyOpen` and `ALLOWED_PROXY_PORTS` in `src/egress.ts`, which delegates to `validateUrl`; `isCloudMetadataHost` in `packages/safety/network/src/cloud-metadata.ts`; the relay (`createEgressRelay`) connects to the validated addresses, never the name | `src/__tests__/egress.test.ts`, `src/__tests__/it/egress.it.test.ts`, the DSK-003 cases in `packages/wiring/src/__tests__/compose-desktop.test.ts`, `packages/safety/network/src/__tests__/cloud-metadata.test.ts` |
| On-screen text is scanned for injection | Layer 1: tools set `outputIsUntrusted`, so core's `handleUntrustedResult` in `packages/core/src/agent-loop/result-defense.ts` wraps and scans the OCR text. Layer 2: `scanScreenText` in `src/screen-text.ts` marks the session guarded (`markGuarded` in `src/manager.ts`), which arms the risk classifier | `src/__tests__/screen-text.test.ts`, `src/__tests__/tools.test.ts` |
| A step and time budget per run; the clock starts at the run's first step and excludes human takeover time; a call that waited out a takeover is not performed and spends no step | `nextStep` in `src/manager.ts` throws `not_available` past `desktop.maxStepsPerRun` and `desktop.maxRunMinutes`; `runAction` in `src/tools/common.ts` skips the action after a takeover (D12) | `src/__tests__/manager.test.ts` ("step budget exhausted", "time budget exhausted"), `src/__tests__/it/loop.it.test.ts` |
| Old screenshots leave the model's context | `ageRunImages` in `packages/core/src/agent-loop/vision-aging.ts`, called from `packages/core/src/agent-loop.ts` | `packages/core/src/agent-loop/__tests__/vision-aging.test.ts`, `packages/core/src/__tests__/run-image-aging.test.ts` |
| Screenshots never enter `sessions.db` | The persisted `tool_result` keeps text only; the PNG lives in the recording (plan 08 D8) | no dedicated test; stated here as a design property, not a pinned one |
| Recordings expire | `prune` in `src/recorder.ts`, called on start-up and then hourly by `packages/wiring/src/compose-desktop.ts` with `desktop.recording.retainDays`, and by `ethos desktop prune` | `src/__tests__/recorder.test.ts` ("prune deletes rows and frames") |
| Typed text is redacted in recordings | `redactArgs` in `src/recorder.ts` | `src/__tests__/recorder.test.ts` ("redacts secrets elsewhere in args") |
| The daemon runs no shell on model text | `execFile` with an argv array; key combos from the allowlist in `src/daemon/keysym.ts` | `src/daemon/__tests__/desktopd.test.ts` |
| Orphaned containers are reaped, and a start never replaces a container a live other process owns | `reapOrphans` and `assertNoLiveForeignOwner` in `src/manager.ts` |
| A recorded step never collides with an earlier one after a container restart; a refused duplicate never overwrites a frame | `open` in `src/manager.ts` seeds the run number from `maxRunSeq` (`extensions/session-sqlite/src/desktop-steps.ts`); `appendStep` in `src/recorder.ts` writes the row before the frame | `src/__tests__/manager.test.ts`, `src/__tests__/recorder.test.ts`, `extensions/session-sqlite/src/__tests__/desktop-steps.test.ts` |
| The approval outcome of a flagged call is recorded (`granted`, or `denied` with no frame) | the classifier marks the call (`markApprovalAsked`), `runAction` records `granted`, `after_tool_call` in `packages/wiring/src/compose-desktop.ts` records `denied` | `packages/wiring/src/__tests__/compose-desktop.test.ts` |
| Screenshot bytes never reach `before_llm_call`, `after_llm_call` or the request dump store | `hookMessages` in `packages/core/src/agent-loop/result-images.ts`, used by `stages/stream-step.ts` | `packages/core/src/__tests__/llm-payload-images.test.ts` | `src/__tests__/manager.test.ts` |

### Desktop tools are not in the post-read downgrade set

Every desktop tool reads untrusted pixels, so each result arms core's post-read downgrade window. The
default downgrade set (`DEFAULT_DOWNGRADED_TOOLS` in `packages/safety/injection/src/downgrade.ts`)
holds `browser_click` and `browser_type`. Putting `desktop_*` there would block every action after the
first screenshot, so the desktop tools are left out on purpose (plan 08 D14). Desktop risk is decided
per call instead: by the declared effect and the screen content (`src/risk.ts`), and by the guarded
flag after an injection hit. A personality that sets `postReadDowngrade.tools` explicitly can still
list desktop tools. No test pins the exclusion; it is the absence of an entry.

## Limitations

- The image ships Firefox ESR and Chromium (Debian `chromium`; Google Chrome has no Linux arm64 build). Start Chromium with `ethos-browser <url>`, which passes `--no-sandbox` because the container is the isolation boundary (`image/Dockerfile`).
- The risk classifier is a heuristic. Icon-only buttons, non-English UI and tiny text escape the OCR
  rules, and the model-declared `effect` is trusted. The hard backstop is `desktop.network: none`
  with approval mode `manual`, which is the safe default.
- OCR does not catch every injection: text in images, light-on-light text and rotated text slip past
  layer 1 and layer 2. OCR is also noisy on small or stylised fonts, so the agent sometimes misreads
  a screen.
- The native Anthropic adapter loses `effect`: its tool schemas have no such field, so every mapped
  call carries `effect: 'unknown'` (`src/native-map.ts`) and rule 1 of the classifier never fires for
  it. Rules 2, 3 and the guarded-session rule still apply. `desktop.native` stays `off` until the A/B
  on the eval suite.
- Approval mode `off` plus the `allowAutoApproveDangerousTools` capability (the terminal gate always
  passes it) auto-approves desktop sends and payments in `ethos chat`. Use `manual` or `smart`.
- Take-over waits at most 5 s for an in-flight agent op (`takeWaitMs`, `src/input-lock.ts`). An op that
  is still running after that can still send input (a long `type`, a drag) while the person drives.
- A human take-over is not observed action by action. The recording holds frames at take-over and
  hand-back only, plus a system step.
- Frames may show secrets the agent typed. Typed text is redacted in the step row, but PNG frames are
  stored as captured. `desktop.recording.retainDays` (default 14) and the private frames route limit
  the exposure.
- `desktopd` handles requests strictly in order, so a slow `ocr` delays proxy traffic for its duration.
- The `openai-compat` provider declares `visionImages` for every model (`extensions/llm-openai-compat/src/index.ts`),
  so a model that cannot read images may be sent screenshots and fail. Use a vision model.
- The team-loop path is not wired: a desktop only exists for sessions started through the normal
  `createAgentLoop` composition, not inside a team member run.
- `acceptance-check-executor` does not receive the risk classifier, so a goal check that drives the
  desktop is not approval-gated.
- The `docker run` flags duplicate part of execution-docker's flag builder (plan 08 D6). A shared
  helper is a later refactor.
- The start-up reaper (`reapOrphans` in `src/manager.ts`) removes only containers whose `ethos.owner`
  label names a dead process on this host, or unlabeled ones older than `desktop.idleTimeoutMin`.
  A recycled pid keeps a dead owner's container alive until the pid exits, and a container owned from
  another host is never reaped from here.
- `desktop.recording.video` is accepted but no recorder exists; per-step frames provide replay.
- The Electron desktop app (`apps/desktop/src/main/serve.ts`) does not host the desktop live view or the
  `desktop.*` RPCs: it builds its loop with `disableDocker: true` and passes no `desktopSessions` to
  `createWebApi`, so the computer-use tools are unsupported there. Use `ethos serve` or `ethos boot`.
- A process inside the container running as uid 1000 can write forged lines to desktopd's stdout through
  `/proc/<pid>/fd/1`, and so forge replies to the host (DSK-006). The container is the boundary, and
  the host treats every reply as untrusted data.
- The web lane skips the session-visibility check when this process owns the desktop (DSK-007): today
  there is one owner cookie, so every signed-in viewer of the web API can see any desktop of this
  process. Do not share the web API between people who must not see each other's desktops.
- `effect: 'none'` switches the guarded-session rule off for that call (DSK-008), so a model steered by
  an injection can declare `none`; the OCR rules and the re-check before the action still apply.
- Egress filtering is by host name: domain fronting through a shared CDN reaches any host behind the same
  front (DSK-008). Only the allowed ports 80 and 443 are tunnelled.

Run the Docker tests with `ETHOS_DESKTOP_IT=1 pnpm vitest run extensions/tools-desktop/src/__tests__/it`.
