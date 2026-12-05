// render_pdf — HTML to PDF through headless Chromium (../render-pdf.ts).
//
// The real-browser cases skip where no Playwright Chromium is installed
// (`HAS_CHROMIUM`, ./credential-fixture.ts); the reach refusal and the
// not_available path run everywhere because neither launches a browser.

import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ScopedFsImpl } from '@ethosagent/core';
import type { Storage, ToolContext, ToolResult } from '@ethosagent/types';
import type { Browser } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createBrowserTools } from '../index';
import { createRenderPdfTool, type PdfLauncher } from '../render-pdf';
import { HAS_CHROMIUM } from './credential-fixture';

const ROOT = join(tmpdir(), 'ethos-render-pdf-test', 'reports');
const OUTSIDE = join(tmpdir(), 'ethos-render-pdf-test', 'elsewhere');

/** Records every write; only what ScopedFsImpl calls is implemented. */
function memoryStorage(): { storage: Storage; files: Map<string, Uint8Array> } {
  const files = new Map<string, Uint8Array>();
  const storage = {
    write: async (path: string, content: string | Uint8Array) => {
      files.set(path, typeof content === 'string' ? new TextEncoder().encode(content) : content);
    },
    mkdir: async () => {},
  } as unknown as Storage;
  return { storage, files };
}

function makeCtx(storage: Storage, writeRoots: string[]): ToolContext {
  return {
    sessionId: 'render-pdf',
    sessionKey: 'test:render-pdf',
    platform: 'cli',
    workingDir: ROOT,
    personalityId: 'swing-trader',
    currentTurn: 1,
    messageCount: 1,
    abortSignal: new AbortController().signal,
    emit: () => {},
    resultBudgetChars: 80_000,
    // The same boundary production builds in capability-resolver.ts for a
    // `fs_reach: { write: 'from-personality' }` tool.
    scopedFs: new ScopedFsImpl(storage, new Set(), new Set(writeRoots)),
  };
}

const DOC = `<!doctype html><html><head><title>Report</title>
<style>body { font-family: sans-serif; } h1 { color: #0a5; }</style></head>
<body><h1>Swing report</h1><p>Two trades, one stop hit.</p></body></html>`;

function failure(r: ToolResult): { code?: string; error?: string; field?: string } {
  expect(r.ok).toBe(false);
  return r as { code?: string; error?: string; field?: string };
}

describe('render_pdf — registration', () => {
  it('is in the browser roster, in the browser toolset, with write reach from the personality', () => {
    const tool = createBrowserTools({}).find((t) => t.name === 'render_pdf');
    expect(tool).toBeDefined();
    expect(tool?.toolset).toBe('browser');
    expect(tool?.capabilities.fs_reach).toEqual({ write: 'from-personality' });
    expect(tool?.capabilities.network).toBeUndefined();
  });
});

/** A launcher that always throws `message`. */
function failing(label: string, message: string): PdfLauncher {
  return {
    label,
    launch: async () => {
      throw new Error(message);
    },
  };
}

/** A PDF-shaped buffer comfortably over MIN_PDF_BYTES. */
const GOOD_PDF = Buffer.from(
  `%PDF-1.4\n1 0 obj << /Type /Page >> endobj\n${'x'.repeat(2048)}\n%%EOF`,
);

/** A launcher handing out a stand-in browser whose `pdf()` yields `pdf`. */
function fake(
  label: string,
  pdf: Uint8Array | Error,
): { launcher: PdfLauncher; closed: () => number } {
  let closes = 0;
  const page = {
    once: () => {},
    setContent: async () => {},
    pdf: async () => {
      if (pdf instanceof Error) throw pdf;
      return pdf;
    },
    emulateMedia: async () => {},
    screenshot: async () => Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
  };
  const context = {
    route: async () => {},
    routeWebSocket: async () => {},
    newPage: async () => page,
  };
  const browser = {
    newContext: async () => context,
    close: async () => {
      closes++;
    },
  } as unknown as Browser;
  return { launcher: { label, launch: async () => browser }, closed: () => closes };
}

describe('render_pdf — path reach', () => {
  it('refuses a path outside the write reach as input_invalid on `path`, naming the roots', async () => {
    let launched = false;
    const tool = createRenderPdfTool({
      launchers: [
        {
          label: 'never',
          launch: async () => {
            launched = true;
            throw new Error('must not launch');
          },
        },
      ],
      writeRoots: () => [ROOT],
    });
    const { storage, files } = memoryStorage();
    const r = await tool.execute(
      { html: DOC, path: join(OUTSIDE, 'report.pdf') },
      makeCtx(storage, [ROOT]),
    );
    const f = failure(r);
    expect(f.code).toBe('input_invalid');
    expect(f.field).toBe('path');
    expect(f.error).toContain(ROOT);
    expect(files.size).toBe(0);
    expect(launched).toBe(false);
  });

  it('refuses a path that does not end in .pdf', async () => {
    const tool = createRenderPdfTool({ launchers: [failing('x', 'no')] });
    const { storage } = memoryStorage();
    const f = failure(
      await tool.execute({ html: DOC, path: join(ROOT, 'report.txt') }, makeCtx(storage, [ROOT])),
    );
    expect(f.code).toBe('input_invalid');
    expect(f.field).toBe('path');
  });
});

describe('render_pdf — fallback chain', () => {
  it('moves to the second method when the first throws, and names it', async () => {
    const second = fake('system Chrome', GOOD_PDF);
    const tool = createRenderPdfTool({
      launchers: [failing('Playwright bundled Chromium', 'boom'), second.launcher],
    });
    const { storage, files } = memoryStorage();
    const path = join(ROOT, 'report.pdf');
    const r = await tool.execute({ html: DOC, path }, makeCtx(storage, [ROOT]));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value).toBe(`PDF written: ${path} (1 page, 2 KB), rendered via system Chrome`);
    expect(files.get(path)).toEqual(GOOD_PDF);
    expect(r.images?.[0]?.mediaType).toBe('image/jpeg');
    expect(second.closed()).toBe(1);
  });

  it('counts bytes that are not a PDF as a failed attempt and closes that browser', async () => {
    const bad = fake('bad', Buffer.from('<html>not a pdf</html>'));
    const tiny = fake('tiny', Buffer.from('%PDF-1.4 tiny'));
    const good = fake('good', GOOD_PDF);
    const tool = createRenderPdfTool({ launchers: [bad.launcher, tiny.launcher, good.launcher] });
    const { storage, files } = memoryStorage();
    const path = join(ROOT, 'report.pdf');
    const r = await tool.execute({ html: DOC, path }, makeCtx(storage, [ROOT]));
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value).toContain('rendered via good');
    expect(files.get(path)).toEqual(GOOD_PDF);
    expect([bad.closed(), tiny.closed(), good.closed()]).toEqual([1, 1, 1]);
  });

  it('closes the browser when rendering throws', async () => {
    const crashing = fake('crashing', new Error('Target page, context or browser has been closed'));
    const tool = createRenderPdfTool({ launchers: [crashing.launcher] });
    const { storage } = memoryStorage();
    const f = failure(
      await tool.execute({ html: DOC, path: join(ROOT, 'report.pdf') }, makeCtx(storage, [ROOT])),
    );
    expect(f.code).toBe('not_available');
    expect(crashing.closed()).toBe(1);
  });

  it('all methods failing returns not_available listing each attempt, the fix, and saves the HTML', async () => {
    const tool = createRenderPdfTool({
      launchers: [
        failing(
          'Playwright bundled Chromium',
          "browserType.launch: Executable doesn't exist at /nope/chrome\n╔══ big banner ══╗",
        ),
        failing('system Chrome', "Chromium distribution 'chrome' is not found"),
        fake('system Edge', Buffer.from('garbage')).launcher,
      ],
    });
    const { storage, files } = memoryStorage();
    const path = join(ROOT, 'report.pdf');
    const f = failure(await tool.execute({ html: DOC, path }, makeCtx(storage, [ROOT])));
    expect(f.code).toBe('not_available');
    expect(f.error).toContain(
      "- Playwright bundled Chromium: browserType.launch: Executable doesn't exist at /nope/chrome",
    );
    expect(f.error).toContain("- system Chrome: Chromium distribution 'chrome' is not found");
    expect(f.error).toContain('- system Edge: renderer returned bytes that are not a PDF');
    expect(f.error).not.toContain('big banner');
    expect(f.error).toContain('pnpm exec playwright install chromium');
    const htmlPath = join(ROOT, 'report.html');
    expect(f.error).toContain(htmlPath);
    expect(new TextDecoder().decode(files.get(htmlPath))).toBe(DOC);
    expect(files.has(path)).toBe(false);
  });
});

describe('render_pdf — write failure', () => {
  it('a Storage error on the PDF write is execution_failed naming the path and cause', async () => {
    const storage = {
      mkdir: async () => {},
      write: async () => {
        throw new Error('ENOSPC: no space left on device');
      },
    } as unknown as Storage;
    const tool = createRenderPdfTool({ launchers: [fake('good', GOOD_PDF).launcher] });
    const path = join(ROOT, 'report.pdf');
    const f = failure(await tool.execute({ html: DOC, path }, makeCtx(storage, [ROOT])));
    expect(f.code).toBe('execution_failed');
    expect(f.error).toContain(path);
    expect(f.error).toContain('ENOSPC');
  });
});

describe.skipIf(!HAS_CHROMIUM)('render_pdf — real Chromium', () => {
  let server: Server;
  let origin = '';
  let hits = 0;

  beforeAll(async () => {
    server = createServer((_req, res) => {
      hits++;
      res.writeHead(200, { 'content-type': 'image/png' });
      res.end();
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((done) => server.close(() => done()));
  });

  it('writes a PDF inside the reach and attaches a JPEG preview', async () => {
    const tool = createRenderPdfTool();
    const { storage, files } = memoryStorage();
    const path = join(ROOT, 'report.pdf');
    const r = await tool.execute(
      { html: DOC, path, format: 'Letter', landscape: true, margin: '10mm' },
      makeCtx(storage, [ROOT]),
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value).toMatch(
      /^PDF written: .*report\.pdf \(1 page, \d+(\.\d)? KB\), rendered via Playwright bundled Chromium$/,
    );
    const bytes = files.get(path);
    expect(bytes).toBeDefined();
    expect(
      Buffer.from(bytes ?? [])
        .subarray(0, 4)
        .toString('latin1'),
    ).toBe('%PDF');
    expect(r.images).toHaveLength(1);
    expect(r.images?.[0]?.mediaType).toBe('image/jpeg');
    // JPEG SOI marker.
    expect(Buffer.from(r.images?.[0]?.data ?? '', 'base64').subarray(0, 2)).toEqual(
      Buffer.from([0xff, 0xd8]),
    );
  });

  it('blocks every network request the document makes', async () => {
    hits = 0;
    const tool = createRenderPdfTool();
    const { storage, files } = memoryStorage();
    const html = `<!doctype html><html><head>
      <link rel="stylesheet" href="${origin}/style.css"></head>
      <body><img src="${origin}/logo.png"><p>offline</p>
      <img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=">
      <script>fetch('${origin}/beacon').catch(() => {});</script></body></html>`;
    const r = await tool.execute(
      { html, path: join(ROOT, 'offline.pdf') },
      makeCtx(storage, [ROOT]),
    );
    expect(r.ok).toBe(true);
    expect(files.size).toBe(1);
    expect(hits).toBe(0);
  });
});
