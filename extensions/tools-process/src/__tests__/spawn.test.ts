import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { minimalHostEnv } from '@ethosagent/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LOG_MAX_BYTES, rotateLogIfNeeded, spawnDetached } from '../spawn';

let dataDir: string;
const spawnedPids: number[] = [];

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(fn: () => boolean, timeoutMs = 5000, intervalMs = 50): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error('waitFor timed out');
}

beforeEach(() => {
  dataDir = join(tmpdir(), `ethos-spawn-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(dataDir, { recursive: true });
});

afterEach(() => {
  while (spawnedPids.length > 0) {
    const pid = spawnedPids.pop();
    if (pid !== undefined) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // already gone
      }
    }
  }
  rmSync(dataDir, { recursive: true, force: true });
});

describe('spawnDetached', () => {
  it('returns a pid and the process is alive', async () => {
    const result = await spawnDetached('p1', 'sleep 30', dataDir, undefined, dataDir);
    spawnedPids.push(result.pid);
    expect(result.pid).toBeGreaterThan(0);
    expect(isAlive(result.pid)).toBe(true);
  });

  it('creates and writes the log files', async () => {
    const result = await spawnDetached('p2', 'echo hello-stdout', dataDir, undefined, dataDir);
    spawnedPids.push(result.pid);
    await waitFor(
      () =>
        existsSync(result.stdoutLog) &&
        readFileSync(result.stdoutLog, 'utf8').includes('hello-stdout'),
    );
    expect(existsSync(result.stderrLog)).toBe(true);
  });

  it('detached child outlives the process that spawned it', async () => {
    // Spawn a short-lived node "parent" that itself spawns a detached `sleep`
    // via spawnDetached, writes the grandchild pid to a file, then exits.
    // The detached grandchild must still be alive after that parent is gone.
    const pidFile = join(dataDir, 'grandchild-pid.txt');
    const spawnModule = join(__dirname, '..', 'spawn.ts');
    const tsxBin = require.resolve('tsx/cli');
    const parentScript = join(dataDir, 'parent.ts');
    writeFileSync(
      parentScript,
      [
        `import { writeFileSync } from 'node:fs';`,
        `import { spawnDetached } from ${JSON.stringify(spawnModule)};`,
        `spawnDetached('gc', 'sleep 10', ${JSON.stringify(dataDir)}, undefined, ${JSON.stringify(dataDir)}).then((r) => writeFileSync(${JSON.stringify(pidFile)}, String(r.pid), 'utf8'));`,
      ].join('\n'),
      'utf8',
    );
    // Run the parent to completion — execFileSync returns only after it exits.
    // Cap the wait so a stuck subprocess fails this test fast instead of
    // wedging the whole vitest run.
    execFileSync(process.execPath, [tsxBin, parentScript], { timeout: 30_000 });
    const grandchildPid = Number(readFileSync(pidFile, 'utf8').trim());
    spawnedPids.push(grandchildPid);
    // Parent process has fully exited; grandchild must still be alive.
    expect(grandchildPid).toBeGreaterThan(0);
    expect(isAlive(grandchildPid)).toBe(true);
  });

  it('detached child is in its own process group (survives parent group signals)', async () => {
    const result = await spawnDetached('p4', 'sleep 10', dataDir, undefined, dataDir);
    spawnedPids.push(result.pid);
    // detached:true puts the child in a new process group whose pgid === child pid.
    const pgid = Number(
      execFileSync('ps', ['-o', 'pgid=', '-p', String(result.pid)])
        .toString()
        .trim(),
    );
    expect(pgid).toBe(result.pid);
  });
});

describe('minimalHostEnv (F3 — no host secret leak)', () => {
  it('forwards only the passthrough allowlist, not arbitrary host secrets', () => {
    process.env.ETHOS_TEST_SECRET = 'super-secret-token';
    try {
      const env = minimalHostEnv(undefined);
      expect(env.ETHOS_TEST_SECRET).toBeUndefined();
      // PATH is on the allowlist (when present on the host) so toolchains work.
      if (process.env.PATH) expect(env.PATH).toBe(process.env.PATH);
    } finally {
      process.env.ETHOS_TEST_SECRET = undefined;
    }
  });

  it('merges the caller-explicit env on top of the allowlist', () => {
    const env = minimalHostEnv({ MY_VAR: 'v' });
    expect(env.MY_VAR).toBe('v');
  });
});

describe('spawnDetached env (F3)', () => {
  it('does not expose a host secret env var to the spawned child', async () => {
    process.env.ETHOS_LEAK_PROBE = 'leaked-value';
    try {
      const out = join(dataDir, 'env-out.txt');
      // The child prints the probe var; with the clean env it must be empty.
      const result = await spawnDetached(
        'envtest',
        `printf '%s' "$ETHOS_LEAK_PROBE" > ${JSON.stringify(out)}`,
        dataDir,
        undefined,
        dataDir,
      );
      spawnedPids.push(result.pid);
      await waitFor(() => existsSync(out));
      // Give the redirect a beat to flush.
      await new Promise((r) => setTimeout(r, 100));
      expect(readFileSync(out, 'utf8')).toBe('');
    } finally {
      process.env.ETHOS_LEAK_PROBE = undefined;
    }
  });

  it('sets the self-amendment tripwire, and a caller env cannot clear it (D32)', async () => {
    const out = join(dataDir, 'env-tripwire.txt');
    const result = await spawnDetached(
      'envtripwire',
      `printf '%s' "$ETHOS_TOOL_PROCESS" > ${JSON.stringify(out)}`,
      dataDir,
      { ETHOS_TOOL_PROCESS: '0' },
      dataDir,
    );
    spawnedPids.push(result.pid);
    await waitFor(() => existsSync(out) && readFileSync(out, 'utf8').length > 0);
    expect(readFileSync(out, 'utf8')).toBe('1');
  });

  it('sets the agent-shell marker so the missions CLI refuses owner-only verbs, and a caller env cannot clear it', async () => {
    const out = join(dataDir, 'env-agent-shell.txt');
    const result = await spawnDetached(
      'envagentshell',
      `printf '%s' "$ETHOS_AGENT_SHELL" > ${JSON.stringify(out)}`,
      dataDir,
      { ETHOS_AGENT_SHELL: '0' },
      dataDir,
    );
    spawnedPids.push(result.pid);
    await waitFor(() => existsSync(out) && readFileSync(out, 'utf8').length > 0);
    expect(readFileSync(out, 'utf8')).toBe('1');
  });

  it('forwards an explicitly-opted env var to the spawned child', async () => {
    const out = join(dataDir, 'env-explicit.txt');
    const result = await spawnDetached(
      'envexplicit',
      `printf '%s' "$EXPLICIT_VAR" > ${JSON.stringify(out)}`,
      dataDir,
      { EXPLICIT_VAR: 'explicit-ok' },
      dataDir,
    );
    spawnedPids.push(result.pid);
    await waitFor(() => existsSync(out) && readFileSync(out, 'utf8').length > 0);
    expect(readFileSync(out, 'utf8')).toBe('explicit-ok');
  });
});

describe('rotateLogIfNeeded', () => {
  it('does nothing when the file is under the size threshold', () => {
    const dir = join(dataDir, 'processes', 'r1');
    mkdirSync(dir, { recursive: true });
    const log = join(dir, 'stdout.log');
    writeFileSync(log, 'small', 'utf8');
    rotateLogIfNeeded(log);
    expect(existsSync(`${log}.1`)).toBe(false);
    expect(readFileSync(log, 'utf8')).toBe('small');
  });

  it('rotates when the file exceeds the size threshold', () => {
    const dir = join(dataDir, 'processes', 'r2');
    mkdirSync(dir, { recursive: true });
    const log = join(dir, 'stdout.log');
    writeFileSync(log, 'x'.repeat(LOG_MAX_BYTES + 1), 'utf8');
    rotateLogIfNeeded(log);
    // current log is renamed to .1, a fresh empty log takes its place
    expect(existsSync(`${log}.1`)).toBe(true);
    expect(existsSync(log)).toBe(true);
    expect(statSync(log).size).toBe(0);
    expect(statSync(`${log}.1`).size).toBe(LOG_MAX_BYTES + 1);
  });

  it('shifts generations and keeps at most 5, dropping the oldest', () => {
    const dir = join(dataDir, 'processes', 'r3');
    mkdirSync(dir, { recursive: true });
    const log = join(dir, 'stdout.log');
    // rotate 7 times; only .1..*.5 should survive plus the live log
    for (let i = 1; i <= 7; i++) {
      writeFileSync(log, `gen${i}-${'x'.repeat(LOG_MAX_BYTES + 1)}`, 'utf8');
      rotateLogIfNeeded(log);
    }
    expect(existsSync(`${log}.1`)).toBe(true);
    expect(existsSync(`${log}.5`)).toBe(true);
    expect(existsSync(`${log}.6`)).toBe(false);
    // newest rotated generation (.1) holds the most recent pre-rotation content (gen7)
    expect(readFileSync(`${log}.1`, 'utf8')).toContain('gen7');
    // oldest surviving (.5) holds gen3 — gen1 and gen2 were dropped
    expect(readFileSync(`${log}.5`, 'utf8')).toContain('gen3');
  });

  it('tolerates concurrent rotation of the same oversized log without throwing', () => {
    const dir = join(dataDir, 'processes', 'r4');
    mkdirSync(dir, { recursive: true });
    const log = join(dir, 'stdout.log');
    writeFileSync(log, 'x'.repeat(LOG_MAX_BYTES + 1), 'utf8');
    // Two observers race through statSync -> renameSync. Neither should throw
    // ENOENT; the loser's rename is a no-op.
    expect(() => {
      rotateLogIfNeeded(log);
      rotateLogIfNeeded(log);
    }).not.toThrow();
    expect(existsSync(`${log}.1`)).toBe(true);
    expect(statSync(log).size).toBe(0);
  });

  it('rotates a fresh-spawn log when it is already oversized', async () => {
    const dir = join(dataDir, 'processes', 'p5');
    mkdirSync(dir, { recursive: true });
    const log = join(dir, 'stdout.log');
    writeFileSync(log, 'x'.repeat(LOG_MAX_BYTES + 1), 'utf8');
    // spawnDetached should rotate the oversized log before re-opening it for append
    const result = await spawnDetached('p5', 'echo after-rotate', dataDir, undefined, dataDir);
    spawnedPids.push(result.pid);
    expect(existsSync(`${log}.1`)).toBe(true);
    await waitFor(() => readFileSync(log, 'utf8').includes('after-rotate'));
    // fresh log should not contain the pre-rotation filler
    expect(readFileSync(log, 'utf8')).not.toContain('xxxxxxxxxx');
  });
});

// V-ES-8 — the allowlist must keep ordinary commands working (git over ssh,
// a corporate proxy, locale, toolchain roots) and still never pass a name
// that looks like a secret or one loaded from ~/.ethos/.env.
const OPERATIONAL_ENV: Record<string, string> = {
  SSH_AUTH_SOCK: '/tmp/ves8-agent.sock',
  HTTPS_PROXY: 'http://proxy.ves8:3128',
  https_proxy: 'http://proxy.ves8:3128',
  NO_PROXY: 'localhost,.ves8',
  LC_CTYPE: 'UTF-8',
  GOPATH: '/tmp/ves8-go',
  NVM_DIR: '/tmp/ves8-nvm',
  XDG_CONFIG_HOME: '/tmp/ves8-xdg',
  TERM_PROGRAM: 'ves8-term',
  COLORTERM: 'truecolor',
  VIRTUAL_ENV: '/tmp/ves8-venv',
  JAVA_HOME: '/tmp/ves8-jdk',
};
const SECRET_ENV: Record<string, string> = {
  VES8_API_KEY: 'ves8-secret-1',
  GITHUB_TOKEN: 'ves8-secret-2',
  AWS_REGION: 'ves8-secret-3',
  NVM_AUTH_TOKEN: 'ves8-secret-4',
  CONDA_PASSWORD: 'ves8-secret-5',
  XDG_SECRET_KEY: 'ves8-secret-6',
  ALL_PROXY: 'ves8-secret-7',
  // V2-SEC-6: a credential inside an allowed family's VALUE, and the
  // *_PWD / *_PASS spellings the name filter used to miss.
  NVM_NODEJS_ORG_MIRROR: 'https://bob:ves8-secret-8@mirror.ves8/node',
  CONDA_CHANNEL_ALIAS: 'https://tok:ves8-secret-9@conda.ves8',
  CONDA_PWD: 'ves8-secret-10',
  XDG_DB_PASS: 'ves8-secret-11',
  LC_VES8_HINT: 'ghp_ves8secret12ves8secret12ves8secret12xx',
};

/** Sets the fixture vars (ALL_PROXY marked as loaded from ~/.ethos/.env) and returns a restore. */
function stageEnv(): () => void {
  const saved = new Map<string, string | undefined>();
  const all = { ...OPERATIONAL_ENV, ...SECRET_ENV, ETHOS_DOTENV_KEYS: 'ALL_PROXY' };
  for (const [k, v] of Object.entries(all)) {
    saved.set(k, process.env[k]);
    process.env[k] = v;
  }
  return () => {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
}

function expectOperationalOnly(out: string): void {
  for (const [k, v] of Object.entries(OPERATIONAL_ENV)) expect(out).toContain(`${k}=${v}\n`);
  for (const v of Object.values(SECRET_ENV)) expect(out).not.toContain(v);
}

describe('minimalHostEnv allowlist (V-ES-8)', () => {
  it('forwards operational vars and withholds secret-shaped and .env-loaded ones', () => {
    const restore = stageEnv();
    try {
      const env = minimalHostEnv(undefined);
      expectOperationalOnly(
        Object.entries(env)
          .map(([k, v]) => `${k}=${v}\n`)
          .join(''),
      );
    } finally {
      restore();
    }
  });
});
