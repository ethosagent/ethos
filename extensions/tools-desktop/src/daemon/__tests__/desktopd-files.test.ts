import { describe, expect, it } from 'vitest';
import { HOME, make } from './desktopd-make';

describe('desktopd ops', () => {
  describe('files', () => {
    it('file_put writes chunks into Inbox, appends, and enforces the 25 MB cap', async () => {
      const { h, d } = make();
      const r1 = await d.handle({
        v: 1,
        id: 1,
        op: 'file_put',
        name: 'a.txt',
        data: Buffer.from('hello ').toString('base64'),
      });
      expect(r1).toMatchObject({ ok: true, path: `${HOME}/Inbox/a.txt`, size: 6 });
      const r2 = await d.handle({
        v: 1,
        id: 2,
        op: 'file_put',
        name: 'a.txt',
        append: true,
        data: Buffer.from('world').toString('base64'),
      });
      expect(r2).toMatchObject({ ok: true, size: 11 });
      expect(h.fs.entries.get(`${HOME}/Inbox/a.txt`)?.data?.toString()).toBe('hello world');

      h.fs.entries.set(`${HOME}/Inbox/big.bin`, {
        kind: 'file',
        data: Buffer.alloc(25 * 1024 * 1024),
      });
      const over = await d.handle({
        v: 1,
        id: 3,
        op: 'file_put',
        name: 'big.bin',
        append: true,
        data: Buffer.from('x').toString('base64'),
      });
      expect(over).toMatchObject({ ok: false, code: 'too_large' });
    });

    it('file_put refuses path-like names, dotfiles, bad base64 and symlink targets', async () => {
      const { h, d } = make();
      const data = Buffer.from('x').toString('base64');
      for (const name of ['../x', 'a/b', '.hidden', '', '..', 'a\0b']) {
        expect(await d.handle({ v: 1, id: 1, op: 'file_put', name, data }), name).toMatchObject({
          ok: false,
          code: 'input_invalid',
        });
      }
      expect(
        await d.handle({ v: 1, id: 2, op: 'file_put', name: 'ok.txt', data: '***' }),
      ).toMatchObject({ code: 'input_invalid' });
      h.fs.entries.set(`${HOME}/Inbox/link`, { kind: 'symlink' });
      expect(await d.handle({ v: 1, id: 3, op: 'file_put', name: 'link', data })).toMatchObject({
        code: 'forbidden',
      });
    });

    it('file_get reads a chunk from Outbox with size and eof', async () => {
      const { h, d } = make();
      h.fs.entries.set(`${HOME}/Outbox`, { kind: 'dir' });
      h.fs.entries.set(`${HOME}/Outbox/out.txt`, { kind: 'file', data: Buffer.from('0123456789') });
      const r = await d.handle({
        v: 1,
        id: 1,
        op: 'file_get',
        name: 'out.txt',
        offset: 2,
        length: 4,
      });
      expect(r).toMatchObject({
        ok: true,
        size: 10,
        offset: 2,
        eof: false,
        data: Buffer.from('2345').toString('base64'),
      });
      const tail = await d.handle({ v: 1, id: 2, op: 'file_get', name: 'out.txt', offset: 6 });
      expect(tail).toMatchObject({
        ok: true,
        eof: true,
        data: Buffer.from('6789').toString('base64'),
      });
    });

    it('file_get refuses .., absolute paths outside Outbox and symlinks', async () => {
      const { h, d } = make();
      h.fs.entries.set(`${HOME}/Outbox`, { kind: 'dir' });
      h.fs.entries.set(`${HOME}/Outbox/link`, { kind: 'symlink' });
      h.fs.entries.set(`${HOME}/Outbox/sub`, { kind: 'dir' });
      h.fs.entries.set(`${HOME}/Outbox/sub/inner-link`, { kind: 'symlink' });
      h.fs.entries.set('/etc/passwd', { kind: 'file', data: Buffer.from('root') });
      for (const name of [
        '../Inbox/a',
        '/etc/passwd',
        `${HOME}/Outbox/../../../etc/passwd`,
        'link',
        'sub/inner-link',
        'a/../../b',
      ]) {
        const r = await d.handle({ v: 1, id: 1, op: 'file_get', name });
        expect(r.ok, name).toBe(false);
        expect(['forbidden', 'input_invalid'], name).toContain(r.ok ? undefined : r.code);
      }
      expect(await d.handle({ v: 1, id: 2, op: 'file_get', name: 'missing.txt' })).toMatchObject({
        ok: false,
        code: 'not_found',
      });
    });

    it('file_get accepts an absolute path that is inside Outbox', async () => {
      const { h, d } = make();
      h.fs.entries.set(`${HOME}/Outbox`, { kind: 'dir' });
      h.fs.entries.set(`${HOME}/Outbox/ok.txt`, { kind: 'file', data: Buffer.from('yo') });
      expect(
        await d.handle({ v: 1, id: 1, op: 'file_get', name: `${HOME}/Outbox/ok.txt` }),
      ).toMatchObject({ ok: true, size: 2 });
    });
  });

  describe('eval ops', () => {
    it('are refused without --eval', async () => {
      const { d } = make();
      expect(await d.handle({ v: 1, id: 1, op: 'eval_setup', files: [] })).toMatchObject({
        ok: false,
        code: 'eval_disabled',
      });
      expect(
        await d.handle({ v: 1, id: 2, op: 'eval_check', kind: 'file_exists', path: `${HOME}/x` }),
      ).toMatchObject({ ok: false, code: 'eval_disabled' });
    });

    it('hello reports eval: true when enabled', async () => {
      const { d } = make({ evalEnabled: true });
      expect(await d.handle({ v: 1, id: 1, op: 'hello' })).toMatchObject({ eval: true });
    });

    it('eval_setup writes seed files under the home directory only', async () => {
      const { h, d } = make({ evalEnabled: true });
      const ok = await d.handle({
        v: 1,
        id: 1,
        op: 'eval_setup',
        files: [{ path: `${HOME}/Desktop/seed.csv`, data: Buffer.from('a,b').toString('base64') }],
      });
      expect(ok).toMatchObject({ ok: true, written: 1 });
      expect(h.fs.entries.get(`${HOME}/Desktop/seed.csv`)?.data?.toString()).toBe('a,b');
      for (const path of ['/etc/cron.d/x', `${HOME}/../etc/x`, 'relative.txt']) {
        const bad = await d.handle({
          v: 1,
          id: 2,
          op: 'eval_setup',
          files: [{ path, data: 'eA==' }],
        });
        expect(bad, path).toMatchObject({ ok: false, code: 'input_invalid' });
      }
    });

    it('eval_check file_exists passes and fails with evidence', async () => {
      const { h, d } = make({ evalEnabled: true });
      h.fs.entries.set(`${HOME}/Outbox/r.txt`, { kind: 'file', data: Buffer.from('z') });
      expect(
        await d.handle({
          v: 1,
          id: 1,
          op: 'eval_check',
          kind: 'file_exists',
          path: `${HOME}/Outbox/r.txt`,
        }),
      ).toMatchObject({ ok: true, pass: true });
      expect(
        await d.handle({
          v: 1,
          id: 2,
          op: 'eval_check',
          kind: 'file_exists',
          path: `${HOME}/Outbox/nope.txt`,
        }),
      ).toMatchObject({ ok: true, pass: false });
    });

    it('eval_check exec_exit0 runs only allowlisted binaries by execFile argv', async () => {
      const { h, d } = make({ evalEnabled: true });
      expect(
        await d.handle({
          v: 1,
          id: 1,
          op: 'eval_check',
          kind: 'exec_exit0',
          binary: 'grep',
          argv: ['-q', 'needle', `${HOME}/Outbox/r.txt`],
        }),
      ).toMatchObject({ ok: true, pass: true });
      expect(h.calls.at(-1)).toMatchObject({
        binary: 'grep',
        argv: ['-q', 'needle', `${HOME}/Outbox/r.txt`],
      });
      h.canned.set('grep', { code: 1, stdout: Buffer.alloc(0), stderr: '' });
      expect(
        await d.handle({
          v: 1,
          id: 2,
          op: 'eval_check',
          kind: 'exec_exit0',
          binary: 'grep',
          argv: ['-q', 'x', 'y'],
        }),
      ).toMatchObject({ ok: true, pass: false });
      expect(
        await d.handle({
          v: 1,
          id: 3,
          op: 'eval_check',
          kind: 'exec_exit0',
          binary: 'bash',
          argv: ['-c', 'true'],
        }),
      ).toMatchObject({ ok: false, code: 'forbidden' });
      expect(await d.handle({ v: 1, id: 4, op: 'eval_check', kind: 'bogus' })).toMatchObject({
        ok: false,
        code: 'input_invalid',
      });
    });
  });
});
