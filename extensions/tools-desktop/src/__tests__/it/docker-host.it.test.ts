// Docker-gated integration test. Runs only with ETHOS_DESKTOP_IT=1 and a reachable Docker daemon:
//   ETHOS_DESKTOP_IT=1 pnpm vitest run extensions/tools-desktop/src/__tests__/it
// The image is ETHOS_DESKTOP_IMAGE (a digest-pinned ref printed by `ethos desktop build-image`);
// when unset, the first `*/ethos-desktop@sha256:...` image in the local store is used.
import { execFileSync, spawnSync } from 'node:child_process';
import type { Duplex } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { containerNameFor, DockerDesktopHost } from '../../host/docker-host';
import type { DesktopChannel, DesktopHandle } from '../../host/types';
import { realDockerProcess } from './real-process';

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

function field(r: unknown, key: string): unknown {
  return typeof r === 'object' && r !== null && key in r ? Reflect.get(r, key) : undefined;
}

/** Minimal RFB 3.8 client: handshake with security type None, then one PointerEvent. */
async function rfbPointer(conn: Duplex, x: number, y: number): Promise<string> {
  let buf = Buffer.alloc(0);
  conn.on('data', (c: Buffer) => {
    buf = Buffer.concat([buf, c]);
  });
  const until = async (n: number) => {
    for (let i = 0; i < 100 && buf.length < n; i++) await new Promise((r) => setTimeout(r, 50));
    if (buf.length < n) throw new Error(`RFB stalled waiting for ${n} bytes (have ${buf.length})`);
  };
  await until(12);
  const banner = buf.subarray(0, 12).toString();
  buf = buf.subarray(12);
  conn.write('RFB 003.008\n');
  await until(2);
  buf = buf.subarray(1 + (buf[0] ?? 0));
  conn.write(Buffer.from([1]));
  await until(4);
  buf = buf.subarray(4);
  conn.write(Buffer.from([1]));
  await until(24);
  const nameLen = buf.readUInt32BE(20);
  await until(24 + nameLen);
  const ev = Buffer.alloc(6);
  ev[0] = 5;
  ev.writeUInt16BE(x, 2);
  ev.writeUInt16BE(y, 4);
  conn.write(ev);
  await new Promise((r) => setTimeout(r, 400));
  return banner;
}

describe.skipIf(!dockerAvailable || !enabled)(
  'DockerDesktopHost (docker)',
  { timeout: 120_000 },
  () => {
    const sessionKey = `it-${process.pid}`;
    const name = containerNameFor(sessionKey);
    let handle: DesktopHandle | undefined;
    let channel: DesktopChannel | undefined;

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
        network: 'none',
        limits: { memoryMb: 2048, cpus: 2, shmMb: 512, pids: 512 },
        variant: 'base',
      });
      channel = await handle.openChannel();
    }, 120_000);

    afterAll(async () => {
      await handle?.stop();
    }, 60_000);

    it('answers hello with the screen size and takes a PNG screenshot', async () => {
      const hello = await channel?.request({ op: 'hello' });
      expect(field(hello, 'screen')).toEqual({ width: 1280, height: 800 });
      const shot = await channel?.request({ op: 'screenshot' });
      const data = field(shot, 'data');
      expect(typeof data).toBe('string');
      const png = Buffer.from(String(data), 'base64');
      expect([...png.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      expect(field(shot, 'width')).toBe(1280);
      expect(field(shot, 'height')).toBe(800);
    });

    it('clicks, settles, and reads OCR and the active window', async () => {
      expect(
        field(await channel?.request({ op: 'pointer', action: 'click', x: 100, y: 100 }), 'ok'),
      ).toBe(true);
      const settle = await channel?.request({ op: 'settle', maxMs: 10_000, timeoutMs: 30_000 });
      expect(field(settle, 'settled')).toBe(true);
      expect(field(await channel?.request({ op: 'ocr', timeoutMs: 30_000 }), 'ok')).toBe(true);
      expect(field(await channel?.request({ op: 'active_window' }), 'ok')).toBe(true);
    });

    it('refuses out-of-screen input and eval ops, and keeps running', async () => {
      await expect(
        channel?.request({ op: 'pointer', action: 'click', x: 5000, y: 0 }),
      ).rejects.toMatchObject({
        desktopCode: 'input_invalid',
      });
      await expect(
        channel?.request({ op: 'eval_check', kind: 'file_exists', path: '/home/ethos/x' }),
      ).rejects.toMatchObject({
        desktopCode: 'eval_disabled',
      });
      expect(field(await channel?.request({ op: 'hello' }), 'ok')).toBe(true);
    });

    it('puts a file into Inbox', async () => {
      const r = await channel?.request({
        op: 'file_put',
        name: 'it.txt',
        data: Buffer.from('hello').toString('base64'),
      });
      expect(field(r, 'path')).toBe('/home/ethos/Inbox/it.txt');
      expect(field(r, 'size')).toBe(5);
    });

    it('ships an Openbox root menu that lists ethos-browser first', () => {
      const xml = execFileSync('docker', ['exec', name, 'cat', '/etc/xdg/openbox/menu.xml'], {
        encoding: 'utf8',
      });
      const commands = [...xml.matchAll(/<command>([^<]+)<\/command>/g)].map((m) => m[1]);
      expect(commands[0]).toBe('/usr/local/bin/ethos-browser');
      expect(commands[1]).toBe('xterm');
    });

    it('runs with no network, no mounts and no published ports', () => {
      const inspect = JSON.parse(execFileSync('docker', ['inspect', name], { encoding: 'utf8' }));
      const c = inspect[0];
      expect(c.HostConfig.NetworkMode).toBe('none');
      expect(c.Mounts).toEqual([]);
      expect(c.HostConfig.PortBindings ?? {}).toEqual({});
      expect(c.Config.Labels['ethos.desktop']).toBe('1');
    });

    it('view VNC (:5900) ignores input, control VNC (:5901) accepts it', async () => {
      const mouse = () =>
        execFileSync('docker', ['exec', name, 'xdotool', 'getmouselocation'], { encoding: 'utf8' });
      await channel?.request({ op: 'pointer', action: 'move', x: 5, y: 5 });
      const view = await handle?.openVnc('view');
      if (!view) throw new Error('no view duplex');
      expect(await rfbPointer(view, 111, 222)).toBe('RFB 003.008\n');
      view.destroy();
      expect(mouse()).toContain('x:5 y:5');
      const control = await handle?.openVnc('control');
      if (!control) throw new Error('no control duplex');
      await rfbPointer(control, 444, 333);
      control.destroy();
      expect(mouse()).toContain('x:444 y:333');
    }, 30_000);
  },
);
