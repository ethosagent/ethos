// `ethos missions` (plan missions Task 1.9): the P1 verbs against a real standalone runtime and a
// real ledger in a temp dir, with fakes only for the host (docker, the claude binary, ports).

import { writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  readMissionsSettingsSha256,
  saveMissionsSettings,
  tryAcquireMissionWriteLock,
} from '@ethosagent/wiring';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const seen = vi.hoisted(() => ({ resolveCalls: 0 }));
vi.mock('@ethosagent/wiring', async (importOriginal) => {
  const real = await importOriginal<typeof import('@ethosagent/wiring')>();
  return {
    ...real,
    resolveMissionRuntime: (...a: Parameters<typeof real.resolveMissionRuntime>) => {
      seen.resolveCalls++;
      return real.resolveMissionRuntime(...a);
    },
  };
});

import { runMissionsCommand } from '../missions';
import {
  activate,
  build,
  charter,
  dataDir,
  env,
  errorOf,
  home,
  run,
  runAgent,
  seed,
  standalone,
  storage,
} from './missions-cli-fixtures';

beforeEach(() => {
  seen.resolveCalls = 0;
});

describe('ethos missions list', () => {
  it('says there are none, then lists id, state and title', async () => {
    expect((await run('list')).lines).toEqual(['No missions.']);
    await seed();
    const out = await run('list');
    expect(out.lines[0]).toMatch(/id\s+personality\s+state\s+title/);
    expect(out.lines[1]).toContain('habit-coach');
    expect(out.lines[1]).toContain('draft');
    expect(out.data).toMatchObject({ missions: [{ id: 'habit-coach', state: 'draft' }] });
  });
});

describe('the status sentence (Task 1.10)', () => {
  it('list and show print the same sentence and verb as the web', async () => {
    await seed();
    const sentence = 'Habit Coach is a draft. Engineer has not started.';
    const list = await run('list');
    expect(list.lines[1]).toContain('Habit Coach is a draft. Engineer has not started.');
    expect(list.data).toMatchObject({
      missions: [{ status: { sentence: expect.stringContaining('is a draft.'), verb: 'Start' } }],
    });
    const show = await run('show', 'habit-coach');
    expect(show.lines).toContain(`Status: ${sentence}`);
    expect(show.lines).toContain('Next: Start');
    expect(show.lines.join('\n')).not.toMatch(/\bL[0-4]\b|yolo|charter|grant|ledger/i);
  });
});

describe('ethos missions show', () => {
  it('prints the state, the plain-word level and the "Runs on" line from resolveMissionRuntime', async () => {
    await seed();
    const out = await run('show', 'habit-coach');
    const text = out.lines.join('\n');
    expect(text).toContain('habit-coach');
    expect(text).toContain('Plans only. Nothing is shipped.');
    expect(text).toContain('Asks you');
    expect(text).not.toMatch(/\bL[0-4]\b|yolo/i);
    expect(out.lines.at(-1)).toBe(
      'Runs on: Model: claude-opus-4 (from Engineer) · Sandbox: none · Coding agent: claude · Judge: none — rubric items go to you',
    );
    expect(seen.resolveCalls).toBe(1);
  });

  it('a git grant adds "Code: <remote> (clone it to see the code)" to the Runs on line and data', async () => {
    const yaml = charter('habit-coach').replace(
      'grant: {}',
      'grant: { git: { remote: /srv/git/habit.git } }',
    );
    const saved = await standalone.missions.save({ yaml, actor: { id: 'cli' } });
    expect(saved.ok, JSON.stringify(saved)).toBe(true);
    const out = await run('show', 'habit-coach');
    expect(out.lines.at(-1)).toMatch(
      / · Code: \/srv\/git\/habit\.git \(clone it to see the code\)$/,
    );
    expect(out.data).toMatchObject({ runsOn: { codeAt: '/srv/git/habit.git' } });
  });

  it('an unknown id is a typed NOT_FOUND', async () => {
    const err = await errorOf(run('show', 'ghost'));
    expect(err.code).toBe('NOT_FOUND');
    expect(err.action).toContain('ethos missions list');
  });
});

describe('ethos missions pause / resume / stop', () => {
  it('moves the mission as actor "cli" and records it on the timeline', async () => {
    await seed();
    await activate();
    const paused = await run('pause', 'habit-coach', '--reason', 'travelling');
    expect(paused.lines[0]).toContain('paused');
    expect(paused.data).toMatchObject({
      mission: { id: 'habit-coach', state: 'paused', pausedReason: 'travelling' },
    });
    const { view } = await standalone.missions.open();
    expect(
      view.listEvents('habit-coach').some((e) => e.kind === 'state_changed' && e.actor === 'cli'),
    ).toBe(true);
    const resumed = await run('resume', 'habit-coach');
    expect(resumed.data).toMatchObject({ mission: { state: 'active' } });
    const stopped = await run('stop', 'habit-coach', '--reason', 'done for now');
    expect(stopped.data).toMatchObject({ mission: { state: 'stopped' } });
    expect((await errorOf(run('resume', 'habit-coach'))).code).toBe('INVALID_INPUT');
  });

  it('refuses an unknown id as NOT_FOUND and a busy lock as retryable DB_BUSY', async () => {
    expect((await errorOf(run('pause', 'ghost'))).code).toBe('NOT_FOUND');
    await seed();
    const held = await tryAcquireMissionWriteLock(dataDir);
    if (!held.ok) throw new Error('could not take the lock');
    try {
      const busy = await errorOf(run('stop', 'habit-coach'));
      expect(busy.code).toBe('DB_BUSY');
      expect(busy.cause).toContain('missions');
    } finally {
      held.release();
    }
  });

  it('pause needs a mission id', async () => {
    expect((await errorOf(run('pause'))).code).toBe('INVALID_INPUT');
  });
});

describe('ethos missions activate', () => {
  it('starts a draft on the sha given', async () => {
    await seed();
    const { view } = await standalone.missions.open();
    const sha = view.getMission('habit-coach')?.charterSha256 as string;
    const started = await run('activate', 'habit-coach', '--sha', sha);
    expect(started.lines[0]).toContain(sha);
    expect(started.data).toMatchObject({ mission: { state: 'active' }, charterSha256: sha });

    await seed('second');
    const second = (await standalone.missions.open()).view.getMission('second');
    const explicit = await run('activate', 'second', '--sha', second?.charterSha256 as string);
    expect(explicit.data).toMatchObject({ mission: { id: 'second', state: 'active' } });
  });

  it('a wrong --sha is a typed refusal that changes nothing; an unknown id is NOT_FOUND', async () => {
    await seed();
    const err = await errorOf(run('activate', 'habit-coach', '--sha', 'deadbeef'));
    expect(err.code).toBe('INVALID_INPUT');
    expect(err.cause).toContain('charter_conflict');
    expect((await standalone.missions.open()).view.getMission('habit-coach')?.state).toBe('draft');
    expect((await errorOf(run('activate', 'ghost'))).code).toBe('NOT_FOUND');
    expect((await errorOf(run('activate'))).code).toBe('INVALID_INPUT');
  });

  it('without --sha it prints the charter summary and the sha, starts nothing, and is a typed error', async () => {
    await seed();
    const sha = (await standalone.missions.open()).view.getMission('habit-coach')
      ?.charterSha256 as string;
    const err = await errorOf(run('activate', 'habit-coach'));
    expect(err.code).toBe('INVALID_INPUT');
    expect(err.cause).toContain('Habit Coach');
    expect(err.cause).toContain('Personality: engineer');
    expect(err.cause).toContain('Plans only. Nothing is shipped.');
    expect(err.cause).toContain('Asks you');
    expect(err.cause).toContain(`Sha: ${sha}`);
    expect(err.action).toContain(`activate habit-coach --sha ${sha}`);
    expect((await standalone.missions.open()).view.getMission('habit-coach')?.state).toBe('draft');
  });

  it('show prints the sha activate asks for', async () => {
    await seed();
    const sha = (await standalone.missions.open()).view.getMission('habit-coach')
      ?.charterSha256 as string;
    expect((await run('show', 'habit-coach')).lines).toContain(`Sha: ${sha}`);
  });
});

describe('ethos missions from an agent shell (ETHOS_AGENT_SHELL=1)', () => {
  it.each([['ETHOS_AGENT_SHELL'], ['ETHOS_TOOL_PROCESS']])(
    '%s=1 alone refuses activate and resume',
    async (variable) => {
      await seed();
      const sha = (await standalone.missions.open()).view.getMission('habit-coach')
        ?.charterSha256 as string;
      const asVariable = (...args: string[]) =>
        runMissionsCommand(args, {
          missions: standalone.missions,
          storage,
          dataDir,
          env,
          shellEnv: { [variable]: '1' },
        });
      const err = await errorOf(asVariable('activate', 'habit-coach', '--sha', sha));
      expect(err.code).toBe('FORBIDDEN');
      expect(err.cause).toContain(`${variable}=1`);
      expect((await standalone.missions.open()).view.getMission('habit-coach')?.state).toBe(
        'draft',
      );
      expect((await errorOf(asVariable('resume', 'habit-coach'))).code).toBe('FORBIDDEN');
    },
  );

  it('records a pause from an agent shell with agent_shell: true, and not from the owner', async () => {
    await seed();
    await activate();
    await runAgent('pause', 'habit-coach');
    const { view } = await standalone.missions.open();
    const paused = view
      .listEvents('habit-coach', { limit: 20 })
      .filter((e) => e.actor === 'cli' && e.payloadJson.includes('"owner_paused"'));
    expect(paused.length).toBeGreaterThan(0);
    expect(paused.some((e) => e.payloadJson.includes('"context":{"agent_shell":true}'))).toBe(true);

    await run('resume', 'habit-coach');
    await run('pause', 'habit-coach');
    const latest = (await standalone.missions.open()).view
      .listEvents('habit-coach', { limit: 1 })
      .at(-1);
    expect(latest?.payloadJson).not.toContain('agent_shell');
  });

  it('refuses activate and resume as owner_terminal_required and changes nothing', async () => {
    await seed();
    const activateErr = await errorOf(runAgent('activate', 'habit-coach'));
    expect(activateErr.code).toBe('FORBIDDEN');
    expect(activateErr.cause).toContain('owner_terminal_required');
    expect(activateErr.action).toContain('own terminal');
    expect((await standalone.missions.open()).view.getMission('habit-coach')?.state).toBe('draft');

    await activate();
    await run('pause', 'habit-coach');
    expect((await errorOf(runAgent('resume', 'habit-coach'))).cause).toContain(
      'owner_terminal_required',
    );
    expect((await standalone.missions.open()).view.getMission('habit-coach')?.state).toBe('paused');
  });

  it('refuses a settings change that widens and allows one that narrows', async () => {
    const before = await readFile(join(dataDir, 'constitution.yaml'), 'utf8');
    const widenings: string[][] = [
      ['set', 'maxLevel', '5'],
      ['set', 'maxUsdPerDay', '51'],
      ['unset', 'maxUsdPerDay'],
      ['unset', 'maxLevel'],
    ];
    for (const args of widenings) {
      const err = await errorOf(runAgent('settings', ...args));
      expect(err.cause, args.join(' ')).toContain('owner_terminal_required');
    }
    expect(await readFile(join(dataDir, 'constitution.yaml'), 'utf8')).toBe(before);

    await run('settings', 'set', 'enabled', 'false');
    for (const args of [
      ['set', 'enabled', 'true'],
      ['set', 'allowYolo', 'true'],
    ]) {
      await run('settings', 'set', 'allowYolo', 'false');
      expect((await errorOf(runAgent('settings', ...args))).cause).toContain(
        'owner_terminal_required',
      );
    }
    // Narrowing, and reading, stay allowed.
    await run('settings', 'set', 'enabled', 'true');
    expect((await runAgent('settings', 'set', 'maxLevel', '2')).data).toMatchObject({
      settings: { maxLevel: 2 },
    });
    expect((await runAgent('settings', 'set', 'enabled', 'false')).data).toMatchObject({
      settings: { enabled: false },
    });
    expect((await runAgent('settings')).lines.join('\n')).toContain('maxLevel');
  });

  it('pause, stop, show, list, trace and export stay allowed', async () => {
    await seed();
    await activate();
    await runAgent('list');
    await runAgent('show', 'habit-coach');
    await runAgent('trace', 'habit-coach');
    await runAgent('export', 'habit-coach');
    expect((await runAgent('pause', 'habit-coach')).data).toMatchObject({
      mission: { state: 'paused' },
    });
    expect((await runAgent('stop', 'habit-coach')).data).toMatchObject({
      mission: { state: 'stopped' },
    });
  });
});

describe('ethos missions trace and export', () => {
  it('trace defaults to the newest 200 events and takes --limit', async () => {
    await seed();
    await activate();
    await run('pause', 'habit-coach');
    await run('resume', 'habit-coach');
    const all = (await run('trace', 'habit-coach')).data.events as unknown[];
    expect(all.length).toBeGreaterThan(1);
    const one = (await run('trace', 'habit-coach', '--limit', '1')).data.events as unknown[];
    expect(one).toHaveLength(1);
    expect((await errorOf(run('trace', 'habit-coach', '--limit', '0'))).code).toBe('INVALID_INPUT');
    expect((await errorOf(run('trace', 'habit-coach', '--limit', 'x'))).code).toBe('INVALID_INPUT');
  });

  it('trace prints the events with actor and lineage ids; export prints one JSON document', async () => {
    await seed();
    await activate();
    const trace = await run('trace', 'habit-coach');
    expect(trace.lines.join('\n')).toMatch(/state_changed|grant_changed|level_changed/);
    expect(trace.data).toMatchObject({ events: expect.any(Array) });
    const exported = await run('export', 'habit-coach');
    expect(exported.raw).toBeDefined();
    const doc: unknown = JSON.parse(exported.raw ?? '');
    expect(doc).toMatchObject({
      mission: { id: 'habit-coach' },
      charterYaml: expect.stringContaining('habit-coach'),
      events: expect.any(Array),
    });
    expect((await errorOf(run('trace', 'ghost'))).code).toBe('NOT_FOUND');
  });
});

describe('ethos missions settings', () => {
  it('shows the ceilings, sets one, unsets one, and refuses an unknown key or value', async () => {
    const shown = await run('settings');
    expect(shown.lines.join('\n')).toContain('maxLevel');
    expect(shown.data).toMatchObject({ settings: { enabled: true, maxLevel: 4 } });
    const set = await run('settings', 'set', 'maxLevel', '2');
    expect(set.data).toMatchObject({ settings: { maxLevel: 2 } });
    const off = await run('settings', 'set', 'enabled', 'false');
    expect(off.data).toMatchObject({ settings: { enabled: false } });
    const unset = await run('settings', 'unset', 'maxUsdPerDay');
    expect(
      (unset.data as { settings: Record<string, unknown> }).settings.maxUsdPerDay,
    ).toBeUndefined();
    expect((await errorOf(run('settings', 'set', 'allowWrites', 'true'))).code).toBe(
      'INVALID_INPUT',
    );
    expect((await errorOf(run('settings', 'set', 'maxLevel', '9'))).code).toBe('INVALID_INPUT');
    expect((await errorOf(run('settings', 'set', 'enabled', 'maybe'))).code).toBe('INVALID_INPUT');
  });
});

describe('ethos missions settings: compare-and-set', () => {
  it('a stale enabled:true save after a CLI disable is refused', async () => {
    const staleSha = await readMissionsSettingsSha256(storage, dataDir);
    await run('settings', 'set', 'enabled', 'false');
    const stale = await saveMissionsSettings(
      storage,
      dataDir,
      { enabled: true, maxLevel: 4 },
      { expectedSha256: staleSha },
    );
    expect(stale).toMatchObject({ ok: false, conflict: true });
    expect((await run('settings')).data).toMatchObject({ settings: { enabled: false } });
  });
});

describe('ethos missions preflight', () => {
  const write = (name: string, text: string): string => {
    const path = join(home, name);
    writeFileSync(path, text);
    return path;
  };

  it('exits 0 when every check passes or is skipped, one line per check', async () => {
    const out = await run('preflight', write('ok.yaml', charter()));
    expect(out.exitCode).toBe(0);
    expect(out.lines[0]).toMatch(/^PASS\s+schema/);
    expect(out.lines.some((l) => l.startsWith('SKIP') && l.includes('sandbox_provider'))).toBe(
      true,
    );
    expect(out.lines.some((l) => l.startsWith('WARN') && l.includes('judge_family'))).toBe(true);
    // No judge model on this host: the rubric is dropped and the checks alone decide (judge_model WARN).
    expect(
      out.lines.some(
        (l) =>
          l.startsWith('WARN') &&
          l.includes(
            'no judge model: written criteria are dropped and the checks alone decide. Fix: configure a judge model for this personality',
          ),
      ),
    ).toBe(true);
    expect(out.lines.at(-1)).toMatch(/0 failed, 2 warnings/);
    expect(out.data).toMatchObject({ ok: true });
  });

  it('exits 1 on any failed check and shows the fix', async () => {
    build({
      config: async () => ({ provider: 'anthropic', model: 'claude-sonnet-4', apiKey: '' }),
    });
    const out = await run('preflight', write('nokey.yaml', charter()));
    expect(out.exitCode).toBe(1);
    const fail = out.lines.find((l) => l.startsWith('FAIL'));
    expect(fail).toContain('llm_key');
    expect(fail).toContain('Fix:');
    expect(out.lines.at(-1)).toMatch(/1 failed/);
  });

  it('an unparseable charter exits 1 with the schema failure, not a crash', async () => {
    const out = await run('preflight', write('bad.yaml', 'id: [x'));
    expect(out.exitCode).toBe(1);
    expect(out.lines[0]).toMatch(/^FAIL\s+schema/);
    expect(out.data).toMatchObject({ checks: [{ id: 'schema', code: 'charter_unparseable' }] });
  });

  it('a missing file is a typed FILE_NOT_FOUND, and no path is a typed INVALID_INPUT', async () => {
    expect((await errorOf(run('preflight', join(home, 'nope.yaml')))).code).toBe('FILE_NOT_FOUND');
    expect((await errorOf(run('preflight'))).code).toBe('INVALID_INPUT');
  });

  it('a saved mission id runs the same checks on its stored charter', async () => {
    await seed('habit-coach');
    const out = await run('preflight', 'habit-coach');
    expect(out.exitCode).toBe(0);
    expect(out.lines[0]).toMatch(/^PASS\s+schema/);
    expect(out.data).toMatchObject({ ok: true });
    const err = await errorOf(run('preflight', 'ghost'));
    expect(err.code).toBe('NOT_FOUND');
  });

  it('a level 2 charter shows each stall with its Fix line naming the key and value', async () => {
    build({
      config: async () => ({
        provider: 'anthropic',
        model: 'claude-sonnet-4',
        apiKey: 'sk-test',
        executionSandbox: { provider: 'docker', workloads: ['evals'] },
      }),
    });
    const text = charter('stall', `workspace: { provider: sandbox-docker }\n`).replace(
      'level: 0',
      'level: 2',
    );
    const out = await run('preflight', write('stall.yaml', text));
    expect(out.exitCode).toBe(1);
    const line = (id: string) => out.lines.find((l) => l.includes(`  ${id}  `)) ?? '';
    expect(line('sandbox_provider')).toContain('Fix: set workspace.provider to "docker"');
    expect(line('workloads')).toContain('Fix: add goals to execution.sandbox.workloads');
    expect(line('verifier_mode')).toContain('Fix: set goals.verifier.mode: required');
    expect(line('merge_path')).toContain('Fix: add grant.git.remote');
    expect(line('judge_family')).toMatch(/^WARN/);
  });

  it('preflight does not save or tick: no mission appears', async () => {
    await run('preflight', write('ok.yaml', charter()));
    expect((await run('list')).lines).toEqual(['No missions.']);
  });
});

describe('usage', () => {
  it('no verb and an unknown verb are typed INVALID_INPUT naming the verbs', async () => {
    for (const args of [[], ['frobnicate']]) {
      const err = await errorOf(run(...args));
      expect(err.code).toBe('INVALID_INPUT');
      expect(err.action).toContain('preflight');
    }
  });
});
