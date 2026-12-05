// ---------------------------------------------------------------------------
// render_pdf — a complete HTML document to a PDF file, through headless
// Chromium running in the Ethos process (not the terminal sandbox, which has
// no browser).
// ---------------------------------------------------------------------------

import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import type { ScopedFs, Tool, ToolContext, ToolResult } from '@ethosagent/types';
import type { Browser, Page } from 'playwright';
import { chromiumLaunchArgs } from './launch-options';
import { getChromium, isPlaywrightInstalled } from './sessions';

/**
 * The fix for "no browser could launch". Both the workspace root and
 * tools-browser resolve the same Playwright, so this installs the revision
 * the launcher below asks for (Chromium plus its headless shell).
 */
export const PLAYWRIGHT_INSTALL_COMMAND = 'pnpm exec playwright install chromium';

/** Smaller than any PDF Chromium emits for a real page; catches truncated output. */
export const MIN_PDF_BYTES = 1024;

const DEFAULT_LAUNCH_TIMEOUT_MS = 30_000;
const DEFAULT_RENDER_TIMEOUT_MS = 30_000;
const ERROR_LINE_MAX = 200;

/** One way to obtain a Chromium. Tried in order; the first that renders wins. */
export interface PdfLauncher {
  /** Human name used in the success value and the failure list. */
  label: string;
  launch(timeoutMs: number): Promise<Browser>;
}

export interface RenderPdfOptions {
  /** Replaces the default chain (tests; a deployment with its own browser). */
  launchers?: PdfLauncher[];
  /** An operator-chosen browser binary; replaces the common install locations. */
  executablePath?: string;
  /**
   * The personality's write roots, for the refusal message only. Wiring passes
   * `CapabilityBackends.personalityFsReach(id).write` — the same set
   * `ctx.scopedFs` enforces. Absent → the message names the config keys.
   */
  writeRoots?: (personalityId?: string) => string[];
  launchTimeoutMs?: number;
  /** Budget for setContent + pdf, per attempt. */
  renderTimeoutMs?: number;
  /** `process.platform` by default; picks the install locations to try. */
  platform?: string;
}

type PdfFormat = 'A4' | 'Letter';

interface RenderPdfArgs {
  html: string;
  path: string;
  format?: PdfFormat;
  landscape?: boolean;
  margin?: string;
}

/** Page size in CSS px at 96 dpi, portrait — the preview viewport. */
const PAGE_PX: Record<PdfFormat, { width: number; height: number }> = {
  A4: { width: 794, height: 1123 },
  Letter: { width: 816, height: 1056 },
};

/** Common install locations, by platform. No PATH probe: tools may not read env. */
export function browserExecutableCandidates(platform: string): string[] {
  if (platform === 'darwin') {
    return [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
    ];
  }
  if (platform === 'linux') {
    return [
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/usr/local/bin/chromium',
      '/snap/bin/chromium',
    ];
  }
  return [];
}

/**
 * The default chain: (a) Playwright's bundled Chromium (headless shell),
 * (b) installed Chrome then Edge through Playwright channels, (c) an explicit
 * executable — the configured one, else each common install location.
 */
export function defaultPdfLaunchers(
  opts: { executablePath?: string; platform?: string } = {},
): PdfLauncher[] {
  const via =
    (extra: { channel?: string; executablePath?: string }) =>
    async (timeoutMs: number): Promise<Browser> => {
      const chromium = await getChromium();
      return chromium.launch({
        headless: true,
        args: chromiumLaunchArgs(),
        timeout: timeoutMs,
        ...extra,
      });
    };
  const executables = opts.executablePath
    ? [opts.executablePath]
    : browserExecutableCandidates(opts.platform ?? process.platform);
  return [
    { label: 'Playwright bundled Chromium', launch: via({}) },
    { label: 'system Chrome', launch: via({ channel: 'chrome' }) },
    { label: 'system Edge', launch: via({ channel: 'msedge' }) },
    ...executables.map((path) => ({
      label: `browser executable ${path}`,
      launch: via({ executablePath: path }),
    })),
  ];
}

function firstLine(err: unknown): string {
  const text = err instanceof Error ? err.message : String(err);
  const line = text.split('\n').find((l) => l.trim() !== '') ?? text;
  const trimmed = line.trim();
  return trimmed.length > ERROR_LINE_MAX ? `${trimmed.slice(0, ERROR_LINE_MAX)}…` : trimmed;
}

/** Same expansion write_file uses: `~/` is home, relative is under the working dir. */
function expandPath(p: string, cwd: string): string {
  const expanded = p.startsWith('~/') ? join(homedir(), p.slice(2)) : p;
  return isAbsolute(expanded) ? resolve(expanded) : resolve(cwd, expanded);
}

/** ScopedFsImpl's refusal shape (packages/core/src/scoped/scoped-fs.ts, `checkReach`). */
function isReachError(err: unknown): err is Error {
  return err instanceof Error && err.message.startsWith('PATH_NOT_REACHABLE:');
}

function outsideReach(
  abs: string,
  err: Error,
  ctx: ToolContext,
  writeRoots?: (personalityId?: string) => string[],
): ToolResult {
  const roots = writeRoots?.(ctx.personalityId);
  const allowed =
    roots === undefined
      ? "Allowed roots are this personality's fs_reach.write and fs_reach.workdir (its config.yaml)."
      : roots.length > 0
        ? `Allowed roots: ${roots.join(', ')}.`
        : 'This personality has no write roots.';
  return {
    ok: false,
    code: 'input_invalid',
    field: 'path',
    error: `Cannot write "${abs}": ${err.message.replace(/^PATH_NOT_REACHABLE:\s*/, '')}. ${allowed}`,
  };
}

/** Pages in a Chromium PDF: one `/Type /Page` object each (`/Pages` is the tree). */
function countPages(pdf: Uint8Array): number {
  const text = Buffer.from(pdf).toString('latin1');
  return (text.match(/\/Type\s*\/Page(?![A-Za-z])/g) ?? []).length;
}

function assertPdf(pdf: Uint8Array): void {
  const head = Buffer.from(pdf.subarray(0, 5)).toString('latin1');
  if (head !== '%PDF-') throw new Error('renderer returned bytes that are not a PDF');
  if (pdf.byteLength < MIN_PDF_BYTES) {
    throw new Error(`renderer returned a ${pdf.byteLength}-byte PDF, too small to be a page`);
  }
}

/** Rejects after `ms`; `onLate` receives the value if it arrives afterwards. */
function withTimeout<T>(
  work: Promise<T>,
  ms: number,
  what: string,
  onLate?: (value: T) => void,
): Promise<T> {
  let timedOut = false;
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      reject(new Error(`${what} timed out after ${ms} ms`));
    }, ms);
  });
  work.then(
    (value) => {
      if (timedOut) onLate?.(value);
    },
    () => undefined,
  );
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

interface Rendered {
  pdf: Uint8Array;
  preview?: string;
  previewError?: string;
}

/**
 * One attempt. The browser is fresh and private to this call — never the
 * user's browse_url session — and closed in `finally` whatever happens
 * (pinned by the "closes the browser" case in __tests__/render-pdf.test.ts).
 */
async function renderWith(
  launcher: PdfLauncher,
  args: Required<Omit<RenderPdfArgs, 'path'>>,
  launchMs: number,
  renderMs: number,
): Promise<Rendered> {
  let browser: Browser | undefined;
  try {
    browser = await withTimeout(launcher.launch(launchMs), launchMs, 'launch', (late) => {
      void late.close().catch(() => undefined);
    });
    const size = PAGE_PX[args.format];
    const viewport = args.landscape ? { width: size.height, height: size.width } : size;
    const context = await browser.newContext({ serviceWorkers: 'block', viewport });
    // Offline by construction: every request is aborted except `data:` and
    // `about:` (inline images, the blank document setContent writes into).
    // Pinned by the "blocks every network request" case in the test file.
    await context.route('**/*', (route) => {
      const url = route.request().url();
      if (url.startsWith('data:') || url.startsWith('about:')) return route.continue();
      return route.abort('blockedbyclient');
    });
    await context.routeWebSocket(/.*/, (ws) => ws.close());
    const page: Page = await context.newPage();

    let onCrash: (() => void) | undefined;
    const crashed = new Promise<never>((_, reject) => {
      onCrash = () => reject(new Error('page crashed while rendering'));
    });
    crashed.catch(() => undefined);
    page.once('crash', () => onCrash?.());

    const render = async (): Promise<Uint8Array> => {
      await page.setContent(args.html, { waitUntil: 'load', timeout: renderMs });
      return page.pdf({
        format: args.format,
        landscape: args.landscape,
        printBackground: true,
        margin: { top: args.margin, right: args.margin, bottom: args.margin, left: args.margin },
      });
    };
    const pdf = await Promise.race([withTimeout(render(), renderMs, 'render'), crashed]);
    assertPdf(pdf);

    // Preview of the first page: the page as printed, at the paper's size.
    // A failed preview does not fail the render — the PDF is the product.
    try {
      await page.emulateMedia({ media: 'print' });
      const shot = await page.screenshot({ type: 'jpeg', quality: 60, timeout: renderMs });
      return { pdf, preview: Buffer.from(shot).toString('base64') };
    } catch (err) {
      return { pdf, previewError: firstLine(err) };
    }
  } finally {
    await browser?.close().catch(() => undefined);
  }
}

function kb(bytes: number): string {
  return (bytes / 1024).toFixed(1).replace(/\.0$/, '');
}

export function createRenderPdfTool(opts: RenderPdfOptions = {}): Tool {
  const launchMs = opts.launchTimeoutMs ?? DEFAULT_LAUNCH_TIMEOUT_MS;
  const renderMs = opts.renderTimeoutMs ?? DEFAULT_RENDER_TIMEOUT_MS;
  const launchers =
    opts.launchers ??
    defaultPdfLaunchers({
      ...(opts.executablePath !== undefined ? { executablePath: opts.executablePath } : {}),
      ...(opts.platform !== undefined ? { platform: opts.platform } : {}),
    });

  return {
    name: 'render_pdf',
    description:
      'Render a complete, self-contained HTML document (inline CSS, images as data: URIs) to a PDF file at `path`. ' +
      'Rendering is offline: any http(s) resource the document references is blocked. ' +
      'The path must be inside this personality’s write reach. Returns the page count and a preview image of the first page.',
    toolset: 'browser',
    // The preview is pixels of agent-supplied HTML, which may carry
    // page-authored text copied from the web (untrusted-roster.test.ts).
    outputIsUntrusted: true,
    maxResultChars: 2_000, // one line on success; the attempt list on failure
    capabilities: {
      // The write boundary: `ctx.scopedFs` is built from this declaration
      // intersected with the personality's fs_reach (`resolveCapabilities`,
      // packages/core/src/capability-resolver.ts) and refuses anything
      // outside it (`ScopedFsImpl.checkReach`, packages/core/src/scoped/scoped-fs.ts).
      fs_reach: { write: 'from-personality' },
    },
    isAvailable: isPlaywrightInstalled,
    schema: {
      type: 'object',
      properties: {
        html: {
          type: 'string',
          description:
            'A complete HTML document (<!doctype html>…). Inline all CSS; embed images as data: URIs — network fetches are blocked.',
        },
        path: {
          type: 'string',
          description:
            'Output file path ending in .pdf (absolute, ~/, or relative to the working directory).',
        },
        format: { type: 'string', enum: ['A4', 'Letter'], description: 'Paper size (default A4).' },
        landscape: { type: 'boolean', description: 'Landscape orientation (default false).' },
        margin: {
          type: 'string',
          description: "CSS length applied to all four sides (default '15mm').",
        },
      },
      required: ['html', 'path'],
    },
    async execute(rawArgs, ctx): Promise<ToolResult> {
      const a = (rawArgs ?? {}) as Partial<RenderPdfArgs>;
      if (typeof a.html !== 'string' || a.html.trim() === '') {
        return { ok: false, code: 'input_invalid', field: 'html', error: 'html is required' };
      }
      if (typeof a.path !== 'string' || !/\.pdf$/i.test(a.path)) {
        return {
          ok: false,
          code: 'input_invalid',
          field: 'path',
          error: 'path is required and must end in .pdf',
        };
      }
      const format = a.format ?? 'A4';
      if (format !== 'A4' && format !== 'Letter') {
        return {
          ok: false,
          code: 'input_invalid',
          field: 'format',
          error: "format is 'A4' or 'Letter'",
        };
      }
      if (a.margin !== undefined && typeof a.margin !== 'string') {
        return {
          ok: false,
          code: 'input_invalid',
          field: 'margin',
          error: 'margin is a CSS length string',
        };
      }
      const fs: ScopedFs | undefined = ctx.scopedFs;
      if (!fs) {
        return {
          ok: false,
          code: 'not_available',
          error: 'Filesystem capability not configured for this personality.',
        };
      }

      const abs = expandPath(a.path, ctx.workingDir);
      // Reach check before any browser starts: mkdir is judged against the
      // write allowlist by the same `checkReach` the write below goes through.
      try {
        await fs.mkdir(dirname(abs));
      } catch (err) {
        if (isReachError(err)) return outsideReach(abs, err, ctx, opts.writeRoots);
        return {
          ok: false,
          code: 'execution_failed',
          error: `Cannot create ${dirname(abs)}: ${firstLine(err)}`,
          cause: err,
        };
      }

      const renderArgs = {
        html: a.html,
        format,
        landscape: a.landscape === true,
        margin: a.margin ?? '15mm',
      };
      const attempts: string[] = [];
      let rendered: (Rendered & { via: string }) | undefined;
      for (const launcher of launchers) {
        if (ctx.abortSignal.aborted) {
          return { ok: false, code: 'execution_failed', error: 'Aborted' };
        }
        try {
          rendered = {
            ...(await renderWith(launcher, renderArgs, launchMs, renderMs)),
            via: launcher.label,
          };
          break;
        } catch (err) {
          attempts.push(`- ${launcher.label}: ${firstLine(err)}`);
        }
      }

      if (!rendered) {
        // Every method failed. Still hand the user the document: the HTML,
        // beside the requested path, through the same reach-checked write.
        const htmlPath = abs.replace(/\.pdf$/i, '.html');
        let fallback: string;
        try {
          await fs.write(htmlPath, a.html);
          fallback = `The HTML was saved instead at ${htmlPath} (open it in a browser and print to PDF).`;
        } catch (err) {
          fallback = `Saving the HTML at ${htmlPath} also failed: ${firstLine(err)}.`;
        }
        return {
          ok: false,
          code: 'not_available',
          error: [
            'No browser could render the PDF. Methods tried:',
            ...attempts,
            `Fix: run \`${PLAYWRIGHT_INSTALL_COMMAND}\` in the Ethos checkout (or install Google Chrome).`,
            fallback,
          ].join('\n'),
        };
      }

      // Through ScopedFs, the reach-checked writer write_file uses. Not
      // atomic: ScopedFs exposes `write` only (no writeAtomic), so a crash
      // mid-write can leave a partial PDF — a limitation, not a guarantee.
      try {
        await fs.write(abs, rendered.pdf);
      } catch (err) {
        if (isReachError(err)) return outsideReach(abs, err, ctx, opts.writeRoots);
        return {
          ok: false,
          code: 'execution_failed',
          error: `Cannot write ${abs}: ${firstLine(err)}`,
          cause: err,
        };
      }

      const pages = countPages(rendered.pdf);
      const value =
        `PDF written: ${abs} (${pages} ${pages === 1 ? 'page' : 'pages'}, ${kb(rendered.pdf.byteLength)} KB), ` +
        `rendered via ${rendered.via}` +
        (rendered.previewError ? `; no preview: ${rendered.previewError}` : '');
      return {
        ok: true,
        value,
        ...(rendered.preview
          ? {
              images: [
                {
                  mediaType: 'image/jpeg' as const,
                  data: rendered.preview,
                  filename: 'pdf-preview.jpg',
                },
              ],
            }
          : {}),
      };
    },
  };
}
