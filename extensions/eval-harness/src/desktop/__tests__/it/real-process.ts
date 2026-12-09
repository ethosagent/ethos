// Test-only real process plumbing for the docker-gated IT. Production wiring has its own copy in
// packages/wiring/src/desktop-docker-process.ts; extensions may not import wiring, and the
// tool-import scan skips `__tests__`.
import { execFile, spawn } from 'node:child_process';
import type { ExecFn, SpawnedProcess, SpawnFn } from '@ethosagent/tools-desktop';

const exec: ExecFn = (bin, argv) =>
  new Promise((resolve, reject) => {
    execFile(
      bin,
      [...argv],
      { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024, timeout: 120_000 },
      (err, stdout, stderr) => {
        if (err && typeof err.code !== 'number') {
          reject(err);
          return;
        }
        resolve({ code: err ? (err.code as number) : 0, stdout, stderr });
      },
    );
  });

const spawnChild: SpawnFn = (bin, argv): SpawnedProcess => {
  const child = spawn(bin, [...argv], { stdio: ['pipe', 'pipe', 'pipe'] });
  return {
    stdin: child.stdin,
    stdout: child.stdout,
    stderr: child.stderr,
    kill: () => {
      child.kill('SIGKILL');
    },
    onExit: (cb) => {
      child.on('exit', cb);
      child.on('error', () => cb(null));
    },
  };
};

export const realDockerProcess = { exec, spawn: spawnChild };
