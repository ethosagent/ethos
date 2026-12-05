import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from '@ethosagent/sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { SQLiteGoalStore } from '../index';

describe('SQLiteGoalStore — verification_level', () => {
  let dir: string;

  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it('verification_level is additive and nullable: added to a v6 db, user_version stays 6', () => {
    dir = mkdtempSync(join(tmpdir(), 'goal-store-vl-'));
    const path = join(dir, 'goals.db');
    const raw = new Database(path);
    raw.exec(`
      CREATE TABLE goals (
        id TEXT PRIMARY KEY, user_id TEXT NOT NULL, personality_id TEXT NOT NULL,
        origin TEXT NOT NULL, source_session TEXT, title TEXT NOT NULL,
        goal_text TEXT NOT NULL, acceptance_criteria TEXT,
        status TEXT NOT NULL DEFAULT 'running', max_attempts INTEGER DEFAULT 3,
        max_cost_usd REAL, deadline TEXT, output_md TEXT, output_partial TEXT,
        error_text TEXT, started_at INTEGER NOT NULL, completed_at INTEGER,
        resume_count INTEGER NOT NULL DEFAULT 0, turn_count INTEGER, tool_count INTEGER,
        token_count INTEGER, cost_usd REAL, max_tool_calls_per_turn INTEGER,
        allow_dangerous_tool_calls INTEGER, max_recovery_attempts INTEGER,
        max_identical_tool_calls INTEGER, plan_md TEXT
      ) STRICT;
    `);
    raw
      .prepare(
        `INSERT INTO goals (id, user_id, personality_id, origin, title, goal_text, status, started_at)
         VALUES ('g_old', 'u', 'p', 'cli', 't', 'g', 'completed', ?)`,
      )
      .run(Date.now());
    raw.pragma('user_version = 6');
    raw.close();

    const store = new SQLiteGoalStore(path);
    expect(store.get('g_old')?.verificationLevel).toBeNull();
    store.close();

    const check = new Database(path);
    const cols = (check.pragma('table_info(goals)') as Array<{ name: string }>).map((c) => c.name);
    const version = (check.pragma('user_version') as Array<{ user_version: number }>)[0]
      ?.user_version;
    check.close();
    expect(cols).toContain('verification_level');
    expect(version).toBe(6);
  });

  it('updateStatus writes verificationLevel', () => {
    const store = new SQLiteGoalStore(':memory:');
    const goal = store.create({
      userId: 'u',
      personalityId: 'p',
      origin: 'cli',
      title: 't',
      goalText: 'g',
    });
    expect(store.get(goal.id)?.verificationLevel).toBeNull();

    store.updateStatus(goal.id, 'completed', { verificationLevel: 'unverified' });
    expect(store.get(goal.id)?.verificationLevel).toBe('unverified');
    expect(store.list()[0]?.verificationLevel).toBe('unverified');
  });
});
