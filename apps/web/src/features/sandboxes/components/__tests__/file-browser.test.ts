import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { parseLs } from '../../lib/activity';
import { FileList, inspectRequest, WakePrompt } from '../FileBrowser';

const LS = [
  'total 8',
  'drwxr-xr-x 2 u g 4096 Jan  1 00:00 src',
  '-rw-r--r-- 1 u g 12 Jan  1 00:00 a.txt',
].join('\n');

describe('FileList', () => {
  it('renders directories and files, directories first', () => {
    const html = renderToStaticMarkup(
      createElement(FileList, {
        entries: parseLs(LS).reverse(),
        onOpenDir: () => {},
        onOpenFile: () => {},
      }),
    );
    expect(html).toContain('src/');
    expect(html).toContain('a.txt');
    expect(html.indexOf('src/')).toBeLessThan(html.indexOf('a.txt'));
  });
});

describe('WakePrompt', () => {
  it('renders the text and an explicit Wake workspace button', () => {
    const html = renderToStaticMarkup(
      createElement(WakePrompt, { text: 'workspace is hibernated', onWake: () => {} }),
    );
    expect(html).toContain('workspace is hibernated');
    expect(html).toContain('Wake workspace');
  });
});

describe('inspectRequest', () => {
  it('never carries wake unless it is exactly true', () => {
    expect('wake' in inspectRequest('k', 'ls', { path: '/workspace' })).toBe(false);
    expect('wake' in inspectRequest('k', 'ls', { path: '/workspace' }, false)).toBe(false);
    expect(inspectRequest('k', 'ls', { path: '/workspace' }, true).wake).toBe(true);
  });

  it('carries only the given fields', () => {
    expect(inspectRequest('k', 'git', { git: 'diff', stat: true })).toEqual({
      key: 'k',
      op: 'git',
      git: 'diff',
      stat: true,
    });
  });
});
