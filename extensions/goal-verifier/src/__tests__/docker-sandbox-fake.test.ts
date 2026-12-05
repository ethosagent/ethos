// Runs DockerCheckSandbox.run against a FAKE `docker` executable on PATH (no daemon needed), so the
// order and the argv of the execs, and every junit cause decided by an exit code, are pinned without
// timing races. The fake is configured through DOCKER_FAKE_* env names (the only ones cliEnv forwards).
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { FsStorage } from '@ethosagent/storage-fs';
import type { Logger } from '@ethosagent/types';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { DockerCheckSandbox } from '../docker-sandbox';
import type { CheckRunPlan } from '../sandbox';

const IMAGE = `debian@sha256:${'a'.repeat(64)}`;
const logger: Logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  child: () => logger,
};

const FAKE = `#!/bin/bash
sub=$1
log() { printf '%s\\n' "$*" >> "$DOCKER_FAKE_LOG"; }
case "$sub" in
  create|start|rm) exit 0 ;;
  inspect) exit 1 ;;
  cp) log cp; exit "\${DOCKER_FAKE_CP_EXIT:-1}" ;;
  exec)
    case "$*" in
      *"kill -KILL -1"*) [ -n "\${DOCKER_FAKE_FREEZE_HANG:-}" ] && { log "freeze hang"; exec sleep 30; }
        log "freeze \${*:1:8}"; [ -n "\${DOCKER_FAKE_FREEZE_SLEEP:-}" ] && sleep "$DOCKER_FAKE_FREEZE_SLEEP"
        exit "\${DOCKER_FAKE_FREEZE_EXIT:-0}" ;;
      *"[ -f /out/junit.xml ]"*)
        log probe
        [ -n "\${DOCKER_FAKE_PROBE_HANG:-}" ] && exec sleep 30
        exit "\${DOCKER_FAKE_PROBE_EXIT:-1}" ;;
      *"mkdir -m"*) log mkdir; exit 0 ;;
      *"cp -a -t"*) log "prelude \${*:1:7}"; exit 0 ;;
      *) log check; exit 0 ;;
    esac ;;
  *) exit 0 ;;
esac
`;

describe('DockerCheckSandbox.run against a fake docker CLI', () => {
  const root = mkdtempSync(join(tmpdir(), 'ethos-fakedocker-'));
  const bin = join(root, 'bin');
  const ws = join(root, 'ws');
  const logFile = join(root, 'log.txt');
  const info = userInfo();

  beforeAll(() => {
    mkdirSync(bin);
    mkdirSync(ws);
    mkdirSync(join(root, 'eh'));
    writeFileSync(join(bin, 'docker'), FAKE);
    chmodSync(join(bin, 'docker'), 0o755);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(logFile, { force: true });
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  const sandbox = (limits?: { cpTimeoutMs?: number }) =>
    new DockerCheckSandbox({
      storage: new FsStorage(),
      stagingRoot: join(root, 'staging'),
      memoryMb: 256,
      diskMb: 0,
      uid: info.uid,
      gid: info.gid,
      logger,
      image: IMAGE,
      ethosHome: join(root, 'eh'),
      ...(limits ? { limits } : {}),
    });

  const plan: CheckRunPlan = {
    goalId: 'goal1',
    attemptN: 1,
    checkId: 'c1',
    image: IMAGE,
    run: 'true',
    timeoutSec: 60,
    network: 'none',
    env: {},
    workspace: { hostPath: ws, mode: 'snapshot' },
    lockedFiles: [],
    wantJUnit: true,
  };

  async function run(
    fake: Record<string, string> = {},
    limits?: { cpTimeoutMs?: number },
  ): Promise<{ r: Awaited<ReturnType<DockerCheckSandbox['run']>>; log: string[] }> {
    vi.stubEnv('PATH', `${bin}:${process.env.PATH ?? ''}`);
    vi.stubEnv('DOCKER_FAKE_LOG', logFile);
    for (const [k, v] of Object.entries(fake)) vi.stubEnv(`DOCKER_FAKE_${k}`, v);
    const r = await sandbox(limits).run(plan, new AbortController().signal);
    let text = '';
    try {
      text = readFileSync(logFile, 'utf-8');
    } catch {
      text = '';
    }
    return { r, log: text.split('\n').filter((l) => l !== '') };
  }
  const tags = (log: string[]) => log.map((l) => l.split(' ')[0]);

  it('K6b: the prelude goes through setupExecArgs (env -i before bash)', async () => {
    const { log } = await run();
    const line = log.find((l) => l.startsWith('prelude '));
    expect(line).toMatch(
      /^prelude exec ethos-verify-\S+ env -i PATH=\/usr\/local\/bin:\/usr\/bin:\/bin bash -c$/,
    );
  });

  it('freezes the check processes (as the check uid) AFTER the check and BEFORE any output read', async () => {
    const { log } = await run();
    expect(tags(log)).toEqual(['mkdir', 'prelude', 'check', 'freeze', 'cp', 'probe']);
    expect(log.find((l) => l.startsWith('freeze '))).toMatch(
      new RegExp(
        `^freeze exec -u ${info.uid}:${info.gid} ethos-verify-\\S+ env -i PATH=\\S+ bash$`,
      ),
    );
  });

  it('does not freeze or read when no report is wanted', async () => {
    vi.stubEnv('PATH', `${bin}:${process.env.PATH ?? ''}`);
    vi.stubEnv('DOCKER_FAKE_LOG', logFile);
    await sandbox().run({ ...plan, wantJUnit: false }, new AbortController().signal);
    expect(tags(readFileSync(logFile, 'utf-8').split('\n').filter(Boolean))).toEqual([
      'mkdir',
      'prelude',
      'check',
    ]);
  });

  it('a freeze that cannot settle (exit 97) is retried, then limit; nothing is read', async () => {
    const { r, log } = await run({ FREEZE_EXIT: '97' });
    expect(tags(log).filter((t) => t === 'freeze')).toHaveLength(3);
    expect(tags(log)).not.toContain('cp');
    expect(tags(log)).not.toContain('probe');
    expect(r).toMatchObject({ junit: null, junitCause: 'limit', exitCode: 0, setupFailed: false });
  });

  it('a freezer killed by the worker (exit 137) is limit too; a docker failure is infra', async () => {
    expect((await run({ FREEZE_EXIT: '137' })).r.junitCause).toBe('limit');
    expect((await run({ FREEZE_EXIT: '125' })).r.junitCause).toBe('infra');
  });

  // D1 rule 12: a worker can SIGTERM the freezer (143), fill the pids cgroup so bash fails (254) or so the
  // exec cannot start (126). None of those is docker's fault, so the cause is the honest worker-forcible
  // 'limit'; only docker's own failure (125, a spawn error) is 'infra'.
  it("a freezer exit that is not docker's own failure is limit, not infra", async () => {
    for (const code of ['143', '254', '126', '1']) {
      expect((await run({ FREEZE_EXIT: code })).r.junitCause, `exit ${code}`).toBe('limit');
    }
    expect((await run({ FREEZE_EXIT: '125' })).r.junitCause).toBe('infra');
  });

  it('a freezer the worker stops is bounded per attempt by cpTimeoutMs (2 s floor), and is limit', async () => {
    const started = Date.now();
    const { r, log } = await run({ FREEZE_HANG: '1' }, { cpTimeoutMs: 300 });
    expect(Date.now() - started).toBeLessThan(15_000);
    expect(tags(log).filter((t) => t === 'freeze')).toHaveLength(3);
    expect(r.junitCause).toBe('limit');
  }, 30_000);

  // M3: the per-attempt timeout is `max(cpTimeoutMs, 2 s)` (FREEZE_MIN_TIMEOUT_MS in docker-sandbox.ts). A
  // freezer that needs 0.5 s must settle under a 100 ms cpTimeoutMs; without the floor it times out 3 times.
  // (The SIGTERM-watcher Docker IT is a regression check for the freeze script, not the RED test for this.)
  it('the freeze timeout has a 2 s floor: a slow freezer under a tiny cpTimeoutMs still settles', async () => {
    const { r, log } = await run({ FREEZE_SLEEP: '0.5' }, { cpTimeoutMs: 100 });
    expect(tags(log).filter((t) => t === 'freeze')).toHaveLength(1);
    expect(tags(log)).toContain('cp');
    expect(r.junitCause).not.toBe('limit');
  });

  it('K25: a probe that finds a regular file we could not copy is infra', async () => {
    expect((await run({ PROBE_EXIT: '0' })).r.junitCause).toBe('infra');
  });

  it('probe exit 1 (nothing regular there) is workspace; any other exit is infra', async () => {
    expect((await run({ PROBE_EXIT: '1' })).r.junitCause).toBe('workspace');
    expect((await run({ PROBE_EXIT: '2' })).r.junitCause).toBe('infra');
    expect((await run({ PROBE_EXIT: '125' })).r.junitCause).toBe('infra');
  });

  it('K24: a probe that times out is infra, never workspace', async () => {
    const { r } = await run({ PROBE_HANG: '1' }, { cpTimeoutMs: 400 });
    expect(r.junitCause).toBe('infra');
  });
});
