# create-ethos-execution-backend

Starter template for an Ethos execution backend plugin.

## Usage

1. Copy this template directory
2. Replace `BACKEND_NAME` in package.json with your backend name
3. Implement the `ExecutionBackend` interface in `src/index.ts`
4. Register via `api.registerExecutionBackend('name', factory)` in activate()

## Key contract

- `exec()` must end with `{ stream: 'exit', code: number }` on natural completion
- `attest()` must honestly reflect confinement capabilities (the framework decides trust, not the name)
- Credentials come from `SecretsResolver`, never from config values
- `mountsFor()` returns mounts derived from personality `fs_reach`; return `[]` if not applicable

## Security

Execution backends are the highest-privilege plugin class. Your backend registers as `<pluginId>/<name>`, where `<pluginId>` is your plugin's canonical id (lowercase letters, digits and `-`; `canonicalPluginId` in `@ethosagent/types`). It cannot resolve until the operator lists that id in `execution.trustedExecutionPlugins` (Settings, Execution, Sandbox); the gate is `guardedExecutionRegistry` in `packages/wiring/src/execution-trust-gate.ts`.
