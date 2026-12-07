// Task 2.5c: a leading `~` in `grant.git.remote` is expanded to the owner's home when the charter is
// parsed (every save, load and revalidate goes through `parseCharter`), never in the grant gate: the
// gate compares normalized absolute paths only, so a `~` it saw would cover nothing.

import { homedir } from 'node:os';
import { describe, expect, it } from 'vitest';
import { grantCovers } from '../act/grant-gate';
import { parseCharter } from '../charter';
import { charterDoc, yamlOf } from './fixtures';

const parseRemote = (remote: string, home?: string) => {
  const parsed = parseCharter(
    yamlOf(charterDoc({ id: 'm1', level: 1, grant: { git: { remote } } })),
    ...(home === undefined ? [] : [{ home }]),
  );
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
  return parsed.charter;
};

describe('grant.git.remote ~ expansion', () => {
  it('expands a leading ~/ to the given home', () => {
    expect(parseRemote('~/repos/app.git', '/home/owner').grant.git?.remote).toBe(
      '/home/owner/repos/app.git',
    );
  });

  it('defaults to the process home', () => {
    expect(parseRemote('~/repos/app.git').grant.git?.remote).toBe(`${homedir()}/repos/app.git`);
  });

  it('leaves absolute paths, URLs and ~user spellings alone', () => {
    expect(parseRemote('/srv/app.git', '/home/owner').grant.git?.remote).toBe('/srv/app.git');
    expect(parseRemote('https://github.com/x/y', '/home/owner').grant.git?.remote).toBe(
      'https://github.com/x/y',
    );
    expect(parseRemote('~root/x.git', '/home/owner').grant.git?.remote).toBe('~root/x.git');
  });

  it('the expanded remote covers a push to its normalized path', () => {
    const charter = parseRemote('~/repos/app.git', '/home/owner');
    expect(
      grantCovers(charter.grant, 1, { class: 'git_push', target: 'git:/home/owner/repos/app.git' }),
    ).toEqual({ ok: true });
  });
});
