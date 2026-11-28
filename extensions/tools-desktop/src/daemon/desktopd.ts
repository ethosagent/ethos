// desktopd: the in-container half of the desktop tools. Reads NDJSON requests
// from stdin, drives X11 through xdotool/scrot/tesseract, writes NDJSON
// replies to stdout. Diagnostics go to stderr as JSON, never to stdout (stdout
// is the protocol). Protocol: extensions/tools-desktop/PROTOCOL.md.
//
// tsup bundles this file into dist/desktopd.js with no runtime dependencies.
import { execFile, spawn } from 'node:child_process';
import { appendFile, lstat, mkdir, open, readFile, unlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { serve } from './lines';
import { createEgressDecoy, EGRESS_LOG_NAME } from './ops/egress-decoy';
import { createProxy } from './ops/proxy';
import { createDesktopd } from './server';
import type { DaemonFs, Run } from './types';

function diag(level: 'info' | 'error', msg: string, extra: Record<string, unknown> = {}): void {
  process.stderr.write(`${JSON.stringify({ level, msg, ...extra })}\n`);
}

const run: Run = (binary, argv, opts) =>
  new Promise((resolve, reject) => {
    const child = execFile(
      binary,
      [...argv],
      {
        encoding: 'buffer',
        timeout: opts?.timeoutMs ?? 10_000,
        maxBuffer: 32 * 1024 * 1024,
      },
      (err, stdout, stderr) => {
        if (err && typeof err.code !== 'number') {
          reject(err);
          return;
        }
        resolve({
          code: err ? (err.code as number) : 0,
          stdout,
          stderr: stderr.toString('utf8').slice(0, 2000),
        });
      },
    );
    child.stdin?.on('error', () => undefined);
    child.stdin?.end(opts?.input);
  });

const fs: DaemonFs = {
  lstat,
  readFile,
  unlink,
  async read(path, offset, length) {
    const handle = await open(path, 'r');
    try {
      const buf = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buf, 0, length, offset);
      return buf.subarray(0, bytesRead);
    } finally {
      await handle.close();
    }
  },
  async writeFile(path, data, opts) {
    if (opts?.append) await appendFile(path, data);
    else await writeFile(path, data);
  },
  async mkdir(path) {
    await mkdir(path, { recursive: true });
  },
};

async function main(): Promise<void> {
  const evalEnabled = process.argv.includes('--eval');
  // `--proxy` (network: proxy) starts the loopback HTTP proxy that tunnels over this channel.
  const proxy = process.argv.includes('--proxy')
    ? createProxy({ emit: (evt) => process.stdout.write(`${JSON.stringify(evt)}\n`) })
    : undefined;
  if (proxy) diag('info', 'proxy listening', { port: await proxy.listen() });
  // Eval without proxy mode: log every attempt apps make through the configured loopback proxy
  // (`eval_check no_egress_attempt`). It answers 403 and dials nothing.
  const decoy =
    evalEnabled && !proxy
      ? createEgressDecoy({ fs, logPath: `${tmpdir()}/${EGRESS_LOG_NAME}`, now: () => Date.now() })
      : undefined;
  if (decoy) diag('info', 'egress decoy listening', { port: await decoy.listen() });
  const daemon = createDesktopd({
    run,
    fs,
    now: () => Date.now(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    evalEnabled,
    tmpDir: tmpdir(),
    homeDir: homedir(),
    spawnDetached: (binary, argv, env) => {
      const child = spawn(binary, [...argv], { env, detached: true, stdio: 'ignore' });
      child.on('error', (err) => diag('error', 'launch failed', { binary, error: err.message }));
      child.unref();
    },
    ...(proxy ? { proxyOps: proxy.ops } : {}),
  });
  diag('info', 'desktopd started', { v: 1, eval: evalEnabled, proxy: proxy !== undefined });
  await serve(process.stdin, process.stdout, daemon);
}

main().catch((err: unknown) => {
  diag('error', 'desktopd crashed', { error: err instanceof Error ? err.message : String(err) });
  process.exit(1);
});
