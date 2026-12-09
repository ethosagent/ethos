import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CONSTITUTION_MISSIONS_KEYS,
  type MissionLevel,
  type MissionMode,
  type MissionState,
} from '@ethosagent/types';
import {
  MISSION_CHARTER_FIELD_KEYS,
  MISSION_CLI_VERBS,
  MISSION_PHASE_ICONS,
  MISSIONS_SETTINGS_FIELD_KEYS,
  MissionGoalPhaseSchema,
  MissionLevelSchema,
  MissionModeSchema,
  MissionPreflightCheckSchema,
  MissionStateSchema,
} from '@ethosagent/web-contracts';
import { GOAL_PHASES, MissionCharterSchema, type PreflightCheckId } from '@ethosagent/wiring';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

// The web contract redefines shapes it may not import (web-contracts sits below the extensions).
// This test is the enforcer for every sentence in packages/web-contracts/src/schema/missions.ts
// that says "mirrors": a key added on one side and not the other fails here.

/** The object inside optional / default / prefault wrappers. */
function unwrap(schema: unknown): unknown {
  let inner = schema;
  while (
    inner instanceof z.ZodOptional ||
    inner instanceof z.ZodDefault ||
    inner instanceof z.ZodPrefault
  ) {
    inner = inner.unwrap();
  }
  return inner;
}

/** Top-level keys, plus one level into each top-level object; deeper is one key. */
function charterControlKeys(): string[] {
  const keys: string[] = [];
  for (const [key, child] of Object.entries(MissionCharterSchema.shape)) {
    const inner = unwrap(child);
    if (inner instanceof z.ZodObject) {
      for (const sub of Object.keys(inner.shape)) keys.push(`${key}.${sub}`);
    } else {
      keys.push(key);
    }
  }
  return keys;
}

describe('missions contract drift', () => {
  it('the charter control keys are exactly the charter schema keys', () => {
    expect([...MISSION_CHARTER_FIELD_KEYS].sort()).toEqual(charterControlKeys().sort());
  });

  it('the settings keys are exactly the constitution missions keys', () => {
    expect([...MISSIONS_SETTINGS_FIELD_KEYS].sort()).toEqual(
      [...CONSTITUTION_MISSIONS_KEYS].sort(),
    );
  });

  it('the CLI verbs are exactly the verbs runMissionsCommand handles', () => {
    const source = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), '..', 'missions.ts'),
      'utf8',
    );
    const body = source.slice(source.indexOf('export async function runMissionsCommand'));
    const handled = [...body.matchAll(/^ {4}case '([a-z-]+)':/gm)].map((m) => m[1]);
    expect([...MISSION_CLI_VERBS].sort()).toEqual(handled.sort());
  });

  // `Record<Union, true>` fails to compile when the engine's union gains or loses a member; the
  // runtime assertion then compares it with the wire enum.
  it('state, level, mode and the preflight check ids match the engine', () => {
    const states: Record<MissionState, true> = {
      draft: true,
      active: true,
      paused: true,
      stopped: true,
      ended: true,
    };
    const levels: Record<MissionLevel, true> = { 0: true, 1: true, 2: true, 3: true, 4: true };
    const modes: Record<MissionMode, true> = { standard: true, yolo: true };
    const checks: Record<PreflightCheckId, true> = {
      schema: true,
      personality: true,
      llm_key: true,
      judge_family: true,
      judge_model: true,
      sandbox_provider: true,
      coding_agent: true,
      local_deploy: true,
      owner_channel: true,
      initiative: true,
      verifier_mode: true,
      workloads: true,
      git_remote: true,
      merge_path: true,
      check_image: true,
      think_ports: true,
      network: true,
      workspace_folder: true,
      workspace_folder_live: true,
      workspace_network: true,
      workspace_network_open: true,
    };
    expect([...MissionStateSchema.options].sort()).toEqual(Object.keys(states).sort());
    expect(MissionLevelSchema.options.map((o) => String(o.value)).sort()).toEqual(
      Object.keys(levels).sort(),
    );
    expect([...MissionModeSchema.options].sort()).toEqual(Object.keys(modes).sort());
    expect([...MissionPreflightCheckSchema.shape.id.options].sort()).toEqual(
      Object.keys(checks).sort(),
    );
  });

  it('the live view phases (plan B2) are exactly the runner goal phases, in order', () => {
    expect([...MissionGoalPhaseSchema.options]).toEqual([...GOAL_PHASES]);
    expect(Object.keys(MISSION_PHASE_ICONS)).toEqual([...GOAL_PHASES]);
  });
});
