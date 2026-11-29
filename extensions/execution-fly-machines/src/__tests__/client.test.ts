// The REST client's file path (exec + base64) and its transport rules, over an inline fetch.
import { describe, expect, it } from 'vitest';
import { createFlyClient } from '../client';
import type { FetchLike } from '../client-like';

const exec = (stdout: string, exit_code = 0) => ({
  status: 200,
  headers: { get: () => null },
  text: async () => JSON.stringify({ stdout, stderr: '', exit_code, exit_signal: 0 }),
});

describe('createFlyClient', () => {
  it('writeFile sends base64 on stdin in whole-base64 chunks, creating then appending', async () => {
    const bodies: Array<{ command: string[]; stdin: string }> = [];
    const fetch: FetchLike = async (_url, init) => {
      bodies.push(JSON.parse(init.body ?? '{}'));
      return exec('');
    };
    const c = createFlyClient({ token: 't', app: 'a', fetch });
    const data = new Uint8Array(400 * 1024).map((_, i) => i % 251);
    await c.writeFile('m1', '/workspace/dir/blob.bin', data);
    expect(bodies).toHaveLength(3);
    expect(bodies[0]?.command[2]).toMatch(/mkdir -p .* base64 -d > "\$1"/);
    expect(bodies[1]?.command[2]).toBe('base64 -d >> "$1"');
    expect(bodies[0]?.command.slice(-1)).toEqual(['/workspace/dir/blob.bin']);
    const back = Buffer.concat(bodies.map((b) => Buffer.from(b.stdin, 'base64')));
    expect(Buffer.compare(back, Buffer.from(data))).toBe(0);
  });

  it('writeFile writes an empty file with one request', async () => {
    let n = 0;
    const fetch: FetchLike = async () => {
      n++;
      return exec('');
    };
    await createFlyClient({ token: 't', app: 'a', fetch }).writeFile(
      'm1',
      '/w/x',
      new Uint8Array(),
    );
    expect(n).toBe(1);
  });

  it('readFile decodes base64 and maps exit 44 to a 404', async () => {
    const bytes = Buffer.from([0, 1, 2, 250, 255]);
    const ok = createFlyClient({
      token: 't',
      app: 'a',
      fetch: async () => exec(bytes.toString('base64')),
    });
    expect(Buffer.from(await ok.readFile('m1', '/w/f')).equals(bytes)).toBe(true);
    const missing = createFlyClient({ token: 't', app: 'a', fetch: async () => exec('', 44) });
    await expect(missing.readFile('m1', '/w/nope')).rejects.toMatchObject({ status: 404 });
  });

  it('a transport failure is status 0 and a non-JSON error body still carries the status', async () => {
    const down = createFlyClient({
      token: 't',
      app: 'a',
      fetch: async () => {
        throw new Error('ECONNRESET');
      },
    });
    await expect(down.getMachine('m1')).rejects.toMatchObject({ status: 0 });
    const html = createFlyClient({
      token: 't',
      app: 'a',
      fetch: async () => ({
        status: 502,
        headers: { get: () => null },
        text: async () => '<html>',
      }),
    });
    await expect(html.getMachine('m1')).rejects.toMatchObject({ status: 502 });
  });

  it('puts the app and machine ids in the path, URL-encoded', async () => {
    const urls: string[] = [];
    const c = createFlyClient({
      token: 't',
      app: 'my app',
      fetch: async (url) => {
        urls.push(url);
        return { status: 200, headers: { get: () => null }, text: async () => '{}' };
      },
    });
    await c.getMachine('a/b');
    expect(urls[0]).toBe('https://api.machines.dev/v1/apps/my%20app/machines/a%2Fb');
  });
});
