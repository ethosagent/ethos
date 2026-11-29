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
No tool starts an application: an agent right-clicks the empty desktop and picks "Web browser (Chromium)" or
"Terminal" from the Openbox menu (`image/openbox-menu.xml`) (see the `computer-use/desktop-operator` skill in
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
bounds are in `docs/content/using/reference/config-yaml/desktop.md` (section
`desktop.*`) and are parsed by `buildDesktop` in `packages/config/src/builders/desktop.ts`. The same
keys are in Settings, Execution, desktop.

## Guarantees and limitations

Each guarantee, the code that enforces it and the test that pins it, and the known limitations, are in
[GUARANTEES.md](./GUARANTEES.md) (AGENTS.md rule 12).

### Desktop tools are not in the post-read downgrade set

Every desktop tool reads untrusted pixels, so each result arms core's post-read downgrade window. The
default downgrade set (`DEFAULT_DOWNGRADED_TOOLS` in `packages/safety/injection/src/downgrade.ts`)
holds `browser_click` and `browser_type`. Putting `desktop_*` there would block every action after the
first screenshot, so the desktop tools are left out on purpose (plan 08 D14). Desktop risk is decided
per call instead: by the declared effect and the screen content (`src/risk.ts`), and by the guarded
flag after an injection hit. A personality that sets `postReadDowngrade.tools` explicitly can still
list desktop tools. No test pins the exclusion; it is the absence of an entry.

Run the Docker tests with `ETHOS_DESKTOP_IT=1 pnpm vitest run extensions/tools-desktop/src/__tests__/it`.
