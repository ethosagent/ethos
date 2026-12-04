# @ethosagent/tools-browser

Headless Chromium tools for navigating, clicking, and typing on web pages, exposing an accessibility-tree view with stable element references.

## Capabilities

| Tool | network | secrets | storage | fs_reach | process |
|------|---------|---------|---------|----------|---------|
| `browse_url` | `{ allowedHosts: ['*'] }` | — | — | — | `{ allowedBinaries: ['docker'] }` |
| `browser_click` | `{ allowedHosts: ['*'] }` | — | — | — | `{ allowedBinaries: ['docker'] }` |
| `browser_type` | `{ allowedHosts: ['*'] }` | — | — | — | `{ allowedBinaries: ['docker'] }` |
| `browser_screenshot` | `{ allowedHosts: ['*'] }` | — | — | — | `{ allowedBinaries: ['docker'] }` |
| `browser_computed_style` | `{ allowedHosts: ['*'] }` | — | — | — | `{ allowedBinaries: ['docker'] }` |
| `browser_vision_click` | `{ allowedHosts: ['*'] }` | — | — | — | `{ allowedBinaries: ['docker'] }` |
| `browser_vision_type` | `{ allowedHosts: ['*'] }` | — | — | — | `{ allowedBinaries: ['docker'] }` |

## Why this exists

`web_extract` reads static HTML; this package drives a real browser for SPAs and forms. The agent never sees pixels — instead it sees a YAML-formatted accessibility tree where every interactive element is tagged with an `@e{n}` reference that subsequent click/type calls use to locate the element by ARIA role + name.

## Tools provided

| Tool name | Toolset | Purpose |
|---|---|---|
| `browse_url` | `browser` | Navigate to a URL and return the page's accessibility tree with `@e{n}` refs. |
| `browser_click` | `browser` | Click an element by its `@e{n}` reference and return the updated tree. |
| `browser_type` | `browser` | Type text (optionally pressing Enter) into an element by `@e{n}`. |
| `browser_screenshot` | `browser` | Capture a JPEG screenshot of the current page, attached to the result as an image. |
| `browser_computed_style` | `browser` | Load a URL and return `getComputedStyle` for the real rendered elements, one record per element. |
| `browser_vision_click` | `browser` | Click an element described in natural language (a11y-first, vision fallback). |
| `browser_vision_type` | `browser` | Type into an element described in natural language (a11y-first, vision fallback). |

Factory: `createBrowserTools(opts?)`. `opts.visionApiKey`, `opts.visionProvider`, `opts.visionModel` enable the vision fallback for `browser_vision_click` and `browser_vision_type`. Also re-exports `parseAriaSnapshot`, `buildA11yTree`, and the `A11yRef` / `A11yResult` / `RawA11yNode` types from `src/a11y.ts`.

## How it works

One `Browser` + `Page` is kept per `ctx.sessionId` in a module-level `Map` (`src/index.ts:31`). `getOrCreateSession` lazy-launches Chromium with `--no-sandbox --disable-setuid-sandbox --disable-gpu`. A `SIGTERM` handler best-effort closes every session on process shutdown.

All three tools gate on `isPlaywrightInstalled()` via `import.meta.resolve('playwright')` (`src/index.ts:10`) — the tools simply disappear from the personality's tool list when Playwright is not present. `browse_url` additionally enforces `http://`/`https://` and runs `checkSsrf` from `@ethosagent/tools-web` before navigating, so the same private-network protections apply.

After every navigation, click, or type, `snapshotPage` calls Playwright's `page.locator('body').ariaSnapshot()` (1.44+) to get a YAML accessibility view. `parseAriaSnapshot` (`src/a11y.ts:48`) regex-scans every line whose role is in `INTERACTIVE_ROLES` (button, link, textbox, checkbox, etc.) and rewrites it with a fresh `@e{n}` token. The map of refs lives on the session and is replaced after every action.

`browser_click` and `browser_type` look up the ref on the session, then locate via `page.getByRole(ref.role, { name: ref.name }).first()` with a 10 s timeout. After clicking, the tools `waitForTimeout(500)` to let navigation/re-render settle before snapshotting again. On error, `browse_url` closes the session (`closeSession` at `src/index.ts:160`); the click and type tools leave the session intact so the agent can retry.

`buildA11yTree` is a parallel, JSON-tree based formatter exposed for tests and for callers that want to format raw `RawA11yNode` data.

## Computed styles

`browser_computed_style` is the only tool here that reports CSS. The accessibility tree carries roles and names but no styling, and a screenshot carries pixels an agent has to guess at, so a question like "how many elements carry this colour" had no evidence behind it. The tool loads a URL, then evaluates a fixed closure (`collectComputedStyles`, `src/browser-computed-style.ts`) that reads `getComputedStyle` per element. Elements, not roles — the count is the point. Only allowlisted property names cross into the page (`COMPUTED_STYLE_PROPERTIES`; a request for anything else is refused with `input_invalid`), the selector list is bounded on count and length, elements the layout does not draw are skipped, and whole records are dropped from the tail to keep the JSON inside the result budget (`considered` vs `returned` reports the difference).

## Gotchas

- Sessions are keyed by `ctx.sessionId`. Two parallel tool calls on the same session will fight over the same `Page` — `executeParallel` runs concurrently, so a personality that allows several browser actions in one turn can race.
- After any successful action, the previous `@e{n}` refs are invalid — the snapshot rebuilds the map from scratch every time. Do not cache refs across calls in the LLM history.
- Element location uses ARIA role + accessible name. If two elements share both, `.first()` wins silently.
- Playwright's Chromium binary is not installed by `pnpm install`. Run `npx playwright install chromium` once.
- The `--no-sandbox` flags are required for some container/CI environments and broaden the trust boundary — do not point this at hostile pages on a privileged host.
- `parseAriaSnapshot` is a regex over YAML, not a YAML parser. Roles whose accessible name contains an unescaped `"` will not be tagged.

## Vision tools

`browser_vision_click` and `browser_vision_type` accept a natural-language `description` instead of an `@e{n}` ref. They use a hybrid strategy:

1. **A11y-first** — Playwright's `ariaSnapshot()` is scanned for a node whose accessible name scores >0.7 against the description (exact match → contains → Jaccard word overlap). If found, the element is clicked/typed with zero LLM calls.
2. **Vision fallback** — If the a11y tree doesn't yield a confident match and `visionApiKey` is configured, a screenshot is sent to the vision model (`claude-haiku-4-5-20251001` for Anthropic, `gpt-4o` for OpenAI). The model returns `{"x":N,"y":N}` coordinates; the tool clicks/types at those pixel coords.
3. **Graceful degradation** — If no `visionApiKey` is set, the tool reports `strategy: 'a11y_only'` and returns `clicked/typed: false` without error.

The `strategy` field in every response tells you which path ran: `'a11y'` | `'vision'` | `'a11y_only'` | `'failed'`.

Vision calls incur cost. The cost is reported as `cost_usd` on the `ToolResult` and aggregated into the session's running spend (visible via `/usage`).

`browser_screenshot` returns `{ dimensions, url }` as text and attaches the JPEG as `ToolResult.images[0]`, so a vision-capable model sees the picture directly. The bytes are not stored in the session transcript.

## Files

| File | Purpose |
|---|---|
| `src/index.ts` | Session map, `browse_url`/`browser_click`/`browser_type`, `createBrowserTools()`. |
| `src/sessions.ts` | `BrowserSession` interface, `sessions` Map, `getOrCreateSession`, `closeSession`, `isPlaywrightInstalled`. |
| `src/a11y.ts` | `INTERACTIVE_ROLES`, `parseAriaSnapshot`, `buildA11yTree`. |
| `src/vision-resolver.ts` | `resolveByA11y` (text-similarity scoring), `resolveByVision` (LLM vision call + cost). |
| `src/browser-screenshot.ts` | `browser_screenshot` tool. |
| `src/browser-computed-style.ts` | `browser_computed_style` tool, its property allowlist, and the in-page collector. |
| `src/browser-vision-click.ts` | `browser_vision_click` tool factory. |
| `src/browser-vision-type.ts` | `browser_vision_type` tool factory. |
| `src/__tests__/` | Tests for snapshot parsing, ref injection, and tree building. |
