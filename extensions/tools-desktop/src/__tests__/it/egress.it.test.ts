// Docker-gated: proxy mode end to end (plan 08 Task 4.3). Runs only with ETHOS_DESKTOP_IT=1:
//   ETHOS_DESKTOP_IT=1 ETHOS_DESKTOP_IMAGE=<ref> pnpm vitest run extensions/tools-desktop/src/__tests__/it/egress
// The container has no curl, so the "client" is a node script run with `docker exec` that speaks
// CONNECT to desktopd's listener on 127.0.0.1:3128, exactly as Firefox does. Firefox itself is not
// driven here (heavy, and it adds nothing the CONNECT path does not already prove).
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createEgressRelay, type EgressRelay } from '../../egress';
import { containerNameFor, DockerDesktopHost } from '../../host/docker-host';
import type { DesktopHandle } from '../../host/types';
import { realDockerProcess } from './real-process';

const execFileAsync = promisify(execFile);
const dockerAvailable = spawnSync('docker', ['info'], { stdio: 'ignore' }).status === 0;
const enabled = process.env.ETHOS_DESKTOP_IT === '1';

function findImage(): string | undefined {
  const fromEnv = process.env.ETHOS_DESKTOP_IMAGE;
  if (fromEnv) return fromEnv;
  const out = execFileSync('docker', ['images', '--format', '{{.Repository}}@{{.Digest}}'], {
    encoding: 'utf8',
  });
  return out.split('\n').find((l) => l.includes('ethos-desktop@sha256:'));
}

/** Prints the CONNECT status line, then (on 200) the first line of an HTTPS GET through the tunnel. */
const CLIENT = `
const net = require('node:net');
const tls = require('node:tls');
const host = process.argv[1];
const s = net.connect(3128, '127.0.0.1');
let buf = '';
s.on('error', (e) => { console.log('ERR ' + e.message); process.exit(0); });
s.write('CONNECT ' + host + ':443 HTTP/1.1\\r\\nHost: ' + host + ':443\\r\\n\\r\\n');
s.on('data', function onData(c) {
  buf += c.toString('latin1');
  if (!buf.includes('\\r\\n\\r\\n')) return;
  s.off('data', onData);
  const status = buf.split('\\r\\n')[0];
  console.log(status);
  if (!status.includes(' 200 ')) { console.log(buf.split('\\r\\n\\r\\n')[1]); process.exit(0); }
  const t = tls.connect({ socket: s, servername: host });
  let r = '';
  t.on('data', (d) => { r += d; if (r.includes('\\r\\n')) { console.log(r.split('\\r\\n')[0]); process.exit(0); } });
  t.on('error', (e) => { console.log('TLS ' + e.message); process.exit(0); });
  t.write('GET / HTTP/1.1\\r\\nHost: ' + host + '\\r\\nConnection: close\\r\\n\\r\\n');
});
setTimeout(() => { console.log('TIMEOUT'); process.exit(0); }, 20000);
`;

describe.skipIf(!dockerAvailable || !enabled)('proxy egress (docker)', { timeout: 120_000 }, () => {
  const sessionKey = `it-egress-${process.pid}`;
  const name = containerNameFor(sessionKey);
  const decisions: string[] = [];
  let handle: DesktopHandle | undefined;
  let relay: EgressRelay | undefined;

  // Async on purpose: the relay runs in this process, so a blocking exec would starve it.
  const viaProxy = async (host: string): Promise<string> =>
    (
      await execFileAsync('docker', ['exec', name, 'node', '-e', CLIENT, host], {
        encoding: 'utf8',
        timeout: 40_000,
      })
    ).stdout;

  beforeAll(async () => {
    const image = findImage();
    if (!image) throw new Error('no ethos-desktop image: run `ethos desktop build-image` first');
    const host = new DockerDesktopHost({
      dockerBin: 'docker',
      readyTimeoutMs: 60_000,
      ...realDockerProcess,
    });
    handle = await host.start({
      sessionKey,
      image,
      resolution: { width: 1280, height: 800 },
      network: 'proxy',
      limits: { memoryMb: 2048, cpus: 2, shmMb: 512, pids: 512 },
      variant: 'base',
    });
    const channel = await handle.openChannel();
    relay = createEgressRelay({
      channel,
      policy: { allow: ['example.com'] },
      onDecision: (d) => decisions.push(`${d.allowed ? 'allow' : 'refuse'}:${d.host}`),
    });
  }, 120_000);

  afterAll(async () => {
    relay?.close();
    await handle?.stop();
  }, 60_000);

  it('refuses a host outside the allowlist with a 403 that names the reason', async () => {
    const out = await viaProxy('example.org');
    expect(out).toContain('403 Forbidden');
    expect(out).toContain('proxy_refused');
    expect(out).toContain('not on the personality allowlist');
    expect(decisions).toContain('refuse:example.org');
  });

  it('refuses the cloud-metadata address', async () => {
    const out = await viaProxy('169.254.169.254');
    expect(out).toContain('403 Forbidden');
    expect(out).toContain('cloud-metadata');
  });

  it('tunnels an allowlisted host (needs internet; refusal paths above do not)', async () => {
    const out = await viaProxy('example.com');
    expect(out).toContain('200 Connection Established');
    expect(out).toMatch(/HTTP\/1\.1 (200|30\d)/);
    expect(decisions).toContain('allow:example.com');
  });

  it('keeps the container on NetworkMode none', () => {
    const inspect = JSON.parse(execFileSync('docker', ['inspect', name], { encoding: 'utf8' }));
    expect(inspect[0].HostConfig.NetworkMode).toBe('none');
    expect(inspect[0].Mounts).toEqual([]);
  });
});
