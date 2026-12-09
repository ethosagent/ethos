// The real process runner, with node standing in for the docker binary (argv[0] is injected).
import { describe, expect, it } from 'vitest';
import { createDockerRun, DockerRunError, hostEnvFor } from '../cli';

const run = createDockerRun({ bin: process.execPath, env: { PATH: process.env.PATH ?? '' } });
const js = (code: string): string[] => ['-e', code];

describe('createDockerRun', () => {
  it('returns the exit code, stdout bytes and stderr', async () => {
    const r = await run(
      js('process.stdout.write("o");process.stderr.write("e");process.exit(4)'),
      {},
    );
    expect(r.exitCode).toBe(4);
    expect(r.stdout.toString()).toBe('o');
    expect(r.stderr).toBe('e');
  });

  it('delivers stdin, text or binary, unchanged', async () => {
    const echo = js('process.stdin.pipe(process.stdout)');
    expect((await run(echo, { stdin: 'héllo' })).stdout.toString()).toBe('héllo');
    const bytes = new Uint8Array([0, 255, 10, 13, 128]);
    expect([...(await run(echo, { stdin: bytes })).stdout]).toEqual([...bytes]);
  });

  it('streams stdout to a callback instead of buffering it', async () => {
    const got: string[] = [];
    const r = await run(
      js('process.stdout.write("a");setTimeout(()=>process.stdout.write("b"),30)'),
      {
        onStdout: (b) => got.push(b.toString()),
      },
    );
    expect(got.join('')).toBe('ab');
    expect(r.stdout.length).toBe(0);
  });

  it('kills the process on timeout with reason timeout', async () => {
    const err = await run(js('setTimeout(()=>{},60000)'), { timeoutMs: 100 }).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(DockerRunError);
    expect((err as DockerRunError).reason).toBe('timeout');
  });

  it('kills the process on abort with reason abort, and refuses an already-aborted signal', async () => {
    const ac = new AbortController();
    const p = run(js('setTimeout(()=>{},60000)'), { signal: ac.signal });
    setTimeout(() => ac.abort(), 50);
    expect(await p.catch((e: unknown) => (e as DockerRunError).reason)).toBe('abort');
    const done = new AbortController();
    done.abort();
    expect(
      await run(js('1'), { signal: done.signal }).catch(
        (e: unknown) => (e as DockerRunError).reason,
      ),
    ).toBe('abort');
  });

  it('fails with reason spawn when the binary does not exist', async () => {
    const missing = createDockerRun({ bin: '/nonexistent/docker', env: {} });
    expect(await missing(['info'], {}).catch((e: unknown) => (e as DockerRunError).reason)).toBe(
      'spawn',
    );
  });

  it('stops a runaway stdout at the cap', async () => {
    const r = await run(js('process.stdout.write("x".repeat(5000))'), {
      maxStdoutBytes: 100,
    }).catch((e: unknown) => e);
    expect((r as DockerRunError).reason).toBe('output-limit');
  });

  it('runs docker with exactly the allow-listed host env', () => {
    expect(
      hostEnvFor({
        PATH: '/bin',
        HOME: '/h',
        DOCKER_HOST: 'unix:///x',
        AWS_SECRET: 's',
        LD_PRELOAD: '/evil',
        ETHOS_MASTER_KEY: 'k',
      }),
    ).toEqual({ PATH: '/bin', HOME: '/h', DOCKER_HOST: 'unix:///x' });
  });
});
