# Ethos — briefing for coding agents

Ethos is an open-source TypeScript agent framework where a personality (a directory of SOUL.md, config.yaml and toolset.yaml) decides the agent's prompt, tools, memory and model.

Read this before you install, configure or build on Ethos for a user. Follow the links for detail; every link below is raw markdown.

## Rules

- Check npm for the current version of every `@ethosagent/*` package (`npm view @ethosagent/cli version`). Never write a version number from memory.
- Verify a command against the CLI reference or `ethos --help` before you tell the user to run it. Never invent a command or flag.
- Prefer a built-in personality (`researcher`, `engineer`, `reviewer`). For a custom one, scaffold it with `ethos personality create`. Never hand-write `config.yaml` from memory.
- Use the glossary for Ethos terms: https://ethosagent.ai/docs/getting-started/glossary.md

## Install

macOS and Linux (installs Node 24 through nvm if missing, then `@ethosagent/cli` from npm):

```bash
curl -fsSL https://ethosagent.ai/install.sh | bash
```

With Node 24 or newer already installed:

```bash
npm install -g @ethosagent/cli
```

Windows: https://ethosagent.ai/docs/using/how-to/install-on-windows.md

Then run `ethos setup`. It writes `~/.ethos/config.yaml` and stores the API key in the secrets vault. Confirm with `ethos --version` and `ethos doctor`.

## Key commands

| Command | What it does |
|---|---|
| `ethos setup` | First-run wizard: provider, model, API key, default personality. |
| `ethos chat` | Interactive chat in the terminal. `ethos chat -q "<prompt>"` runs one turn and exits. |
| `ethos doctor` | Check config, provider auth, session-store integrity and key permissions. |
| `ethos personality list` | List built-in and user personalities. |
| `ethos personality create <name> --blank` | Scaffold a new user personality. `--from <id>` copies an existing one. |
| `ethos personality set <id>` | Make `<id>` the default personality. |
| `ethos secrets set <path> <value>` | Store a secret, e.g. `providers/anthropic/apiKey`. |
| `ethos serve` | Web dashboard and HTTP API on a local port. |
| `ethos gateway start` | Run the channel gateway (Telegram, Slack, Discord and others). |
| `ethos mcp serve` | Serve Ethos over MCP on stdio. `ethos mcp install <client>` wires it into an MCP client. |
| `ethos acp` | Agent Control Protocol server, JSON-RPC over stdin/stdout. |
| `ethos upgrade` | Install the newest `@ethosagent/cli` and keep it only if `ethos doctor` passes. |

Full list: https://ethosagent.ai/docs/using/reference/cli.md

## Where state lives

- Everything lives under `~/.ethos/`; set `ETHOS_STATE_DIR` to use another directory.
- `config.yaml` holds provider, model and default personality; it references secrets as `${secrets:<path>}`.
- `secrets/` holds API keys and tokens; `sessions.db` holds every conversation; `personalities/<id>/` holds user personalities; `logs/` holds logs.

## Build on Ethos

- Contributor quickstart (clone, `pnpm check`, add a tool): https://ethosagent.ai/docs/building/quickstart.md
- Write a plugin: https://ethosagent.ai/docs/building/how-to/create-a-plugin.md
- Plugin SDK reference: https://ethosagent.ai/docs/building/reference/plugin-sdk.md
- Personality files: https://ethosagent.ai/docs/using/reference/personality-yaml.md
- config.yaml: https://ethosagent.ai/docs/using/reference/config-yaml.md

## MCP and ACP

- Use Ethos as an MCP server: https://ethosagent.ai/docs/using/how-to/use-as-mcp-server.md
- ACP and the long-running servers (`ethos acp`, `ethos serve`, `ethos gateway`): https://ethosagent.ai/docs/using/reference/cli/gateway-and-serve.md

## Read the docs as markdown

- Append `.md` to any docs URL: https://ethosagent.ai/docs/using/quickstart.md
- Or send `Accept: text/markdown` to the HTML URL.
- Each markdown page opens with its title, `Source:` (the HTML URL) and `Last updated:`.
- Index of every page: https://ethosagent.ai/llms.txt
- Every page in one file: https://ethosagent.ai/llms-full.txt
- Getting started: https://ethosagent.ai/docs/getting-started/what-is-ethos.md
- User quickstart: https://ethosagent.ai/docs/using/quickstart.md
