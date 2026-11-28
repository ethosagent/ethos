import { execFile, spawn } from 'node:child_process';
import type { ExecFn, SpawnedProcess, SpawnFn } from './docker-host';

/**
 * Real process plumbing for DockerDesktopHost. `execFile` and `spawn` take an
 * argv array, so no shell ever parses an argument, and both inherit the parent
 * environment implicitly (nothing here reads `process.env`).
 */
export const execDocker: ExecFn = (bin, argv) =>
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

export const spawnProcess: SpawnFn = (bin, argv): SpawnedProcess => {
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
