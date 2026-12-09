# @ethosagent/mission-runner

The mission engine's charter layer: `MissionCharterSchema` (strict zod), `checkCharterAgainstConstitution`, `preflightMission` (the one set of setup checks behind the CLI, the web "Check setup" and `save`) and `MissionCharterService`, the single writer of `~/.ethos/missions/<id>/charter.yaml`.

Imports `@ethosagent/types` only; the store, personality registry, keys, Docker and ports reach it through ports (`MissionStore`, `PreflightProbes`) that wiring binds.

```
pnpm vitest run extensions/mission-runner
```
