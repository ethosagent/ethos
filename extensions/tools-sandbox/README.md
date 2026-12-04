# @ethosagent/tools-sandbox

## Purpose

`sandbox_inspect`: a read-only look inside another sandbox workspace (plan 08 Task 1.5.2). An agent can read a goal's recent activity, list a directory, read or tail a file, and run `git status`, `git diff` or `git log` in the goal's box, without changing anything there.

## Public surface

Exported from `src/index.ts` (single entry, no subpaths).

| Export | Kind | One line |
|---|---|---|
| `createSandboxInspectTool` | function | Builds `sandbox_inspect` over a `SandboxInspectPort`. |
| `SandboxInspectPort`, `SandboxInspectOutcome` | types | The consumer port wiring binds (`createSandboxInspectPort`, packages/wiring/src/sandbox-inspect.ts). |
| `planInspect`, `pathAllowed`, `shellWord` | functions | Argument validation and the fixed command templates (`src/argv.ts`). |
| `GIT_READ_ENV`, `GIT_READ_FLAGS`, `gitPrefix`, `gitGuard` | constants, functions | The verified git environment and flags for an untrusted repository. |
| `INSPECT_LIMITS`, `PATH_DENY`, `SANDBOX_INSPECT_TOOL` | constants | Caps (constants, not config keys), the path denylist, the tool name. |

## Seam

Implements `Tool` from `@ethosagent/types` and imports nothing else at runtime. Archcheck layer `extensions`; `tools-read-env-through-ctx` applies, so config reaches the tool through the port. The port is declared here and bound in wiring, so `packages/types` gains no contract.

| Guarantee | Enforced by |
|---|---|
| A command is only ever one of the fixed templates, every argument quoted as one word; anything else is `input_invalid` before any provider call. No op writes. | `planInspect` (`src/argv.ts`); `src/__tests__/argv.test.ts`. |
| Paths are absolute, normalised, inside the workspace root and outside `/proc`, `/sys`, `/dev`; a path that resolves (`realpath -e`) outside the root is refused. | `pathAllowed` (`src/argv.ts`); `extensions/execution-sandbox/src/__tests__/inspector.test.ts`. |
| The repository's config cannot make git run a program (fsmonitor, hooks, external diff, textconv, pager, gpg); a repo with a filter driver is refused. | `GIT_READ_ENV`, `GIT_READ_FLAGS`, `gitGuard` (`src/argv.ts`); `src/__tests__/git-flags.test.ts` on the fake; real git 2.50.1 checked by hand (plan 08 Task 1.5.2 record). |
| The result is wrapped as untrusted and arms the post-read downgrade. | `outputIsUntrusted: true` (`src/index.ts`); `src/__tests__/tool.test.ts`. |
| Only a personality whose toolset lists `sandbox_inspect` sees it. | `buildPersonalityToolExclude` (packages/wiring/src/personality-tool-exclude.ts); `packages/wiring/src/__tests__/sandbox-inspect.test.ts`. |
| Who may read which key: same deployment, goals the caller's personality may see, only the caller's own session; `job:` and `eval:` refused. | `createSandboxInspectPort` (packages/wiring/src/sandbox-inspect.ts); `packages/wiring/src/__tests__/sandbox-inspect.test.ts`. |
| A hibernated workspace is not woken unless `wake: true`; a hibernate or destroy waits for the read; output is scrubbed of bound secrets. | `createSandboxInspector` (extensions/execution-sandbox/src/inspect.ts); `inspector.test.ts` there. |

Limitations:

- The read does not wait for the goal's own running command, so a file being written may be read half-written.
- The git checks run inside the provider's box, not on the host. A shell profile in the box that redefines `git` or `PATH` is not defended against; the inspect exec carries no secret, so such a program learns nothing the box did not already hold.
- The filter-driver check and the command are two execs; a goal that adds a filter driver between them is not caught.
- `wake: true` restores a box and is billed to that workspace; a woken `goal:` workspace is hibernated again after the read.

## Testing

```
pnpm vitest run extensions/tools-sandbox
```
