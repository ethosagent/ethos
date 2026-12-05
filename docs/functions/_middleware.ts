/**
 * Cloudflare Pages Function middleware: markdown content negotiation for the docs.
 *
 * Takes effect only when the Cloudflare Pages project's root directory is `docs/` — Pages looks
 * for `functions/` at the project root. Under any other root, or another host, this file is inert
 * and the site still serves `<route>.md` as a static file.
 *
 * - GET/HEAD on a `/docs` HTML route whose Accept header prefers `text/markdown` gets the
 *   `<route>.md` asset (written by plugins/raw-markdown) with `Vary: Accept`.
 * - HTML docs responses get `Vary: Accept` and `Link: <…md>; rel="alternate"; type="text/markdown"`.
 * - `.md` docs responses get `Link: <html url>; rel="canonical"`.
 *
 * `decide` is the pure part, pinned by docs/scripts/__tests__/negotiate.test.ts. Types are
 * inlined so the docs package needs no Workers type package.
 */

interface AssetFetcher {
  fetch(input: Request | string | URL): Promise<Response>;
}

interface PagesContext {
  request: Request;
  env: { ASSETS: AssetFetcher };
  next(): Promise<Response>;
}

export type Decision =
  /** Serve the markdown asset at `markdownPath` instead of the HTML. */
  | { kind: 'serve-markdown'; markdownPath: string; htmlPath: string }
  /** Pass through; an HTML response gets Vary + an alternate Link to `markdownPath`. */
  | { kind: 'html'; markdownPath: string }
  /** Pass through; the `.md` response gets a canonical Link to `htmlPath`. */
  | { kind: 'markdown'; htmlPath: string }
  | { kind: 'pass' };

/** Quality of the best Accept entry matching `types` (exact media types or wildcards), and its position. */
function quality(accept: string, types: string[]): { q: number; index: number } {
  let best = { q: 0, index: Number.POSITIVE_INFINITY };
  accept.split(',').forEach((part, index) => {
    const [type = '', ...params] = part.trim().toLowerCase().split(';');
    if (!types.includes(type.trim())) return;
    let q = 1;
    for (const p of params) {
      const [k, v] = p.trim().split('=');
      if (k === 'q') q = Number.parseFloat(v ?? '') || 0;
    }
    if (q > best.q) best = { q, index };
  });
  return best;
}

/** True when the Accept header ranks `text/markdown` above HTML (ties go to whichever is listed first). */
export function prefersMarkdown(accept: string | null): boolean {
  if (!accept) return false;
  const md = quality(accept, ['text/markdown', 'text/x-markdown']);
  if (md.q === 0) return false;
  const html = quality(accept, ['text/html', 'application/xhtml+xml', 'text/*', '*/*']);
  return md.q > html.q || (md.q === html.q && md.index < html.index);
}

/** What to do with a request, from its method, path and Accept header alone. */
export function decide(method: string, pathname: string, accept: string | null): Decision {
  if (method !== 'GET' && method !== 'HEAD') return { kind: 'pass' };
  if (pathname !== '/docs' && pathname !== '/docs.md' && !pathname.startsWith('/docs/')) {
    return { kind: 'pass' };
  }
  if (pathname.endsWith('.md')) return { kind: 'markdown', htmlPath: pathname.slice(0, -3) };
  // A last segment with an extension is a file (image, json), not a page.
  const last = pathname.split('/').pop() ?? '';
  if (last.includes('.')) return { kind: 'pass' };
  const htmlPath = pathname.replace(/\/+$/, '') || '/docs';
  const markdownPath = `${htmlPath}.md`;
  if (prefersMarkdown(accept)) return { kind: 'serve-markdown', markdownPath, htmlPath };
  return { kind: 'html', markdownPath };
}

function appendVary(headers: Headers, value: string): void {
  const current = headers.get('Vary');
  if (!current) headers.set('Vary', value);
  else if (
    !current
      .toLowerCase()
      .split(/\s*,\s*/)
      .includes(value.toLowerCase())
  ) {
    headers.set('Vary', `${current}, ${value}`);
  }
}

export const onRequest = async (context: PagesContext): Promise<Response> => {
  const { request } = context;
  const url = new URL(request.url);
  const decision = decide(request.method, url.pathname, request.headers.get('Accept'));

  if (decision.kind === 'pass') return context.next();

  if (decision.kind === 'serve-markdown') {
    const asset = await context.env.ASSETS.fetch(new URL(decision.markdownPath, url.origin));
    if (asset.ok) {
      const res = new Response(request.method === 'HEAD' ? null : asset.body, asset);
      res.headers.set('Content-Type', 'text/markdown; charset=utf-8');
      res.headers.set('Link', `<${url.origin}${decision.htmlPath}>; rel="canonical"`);
      appendVary(res.headers, 'Accept');
      return res;
    }
    // No markdown twin (a non-doc page under /docs): fall through to the HTML.
  }

  const upstream = await context.next();
  const res = new Response(upstream.body, upstream);
  if (decision.kind === 'markdown') {
    if (upstream.ok)
      res.headers.set('Link', `<${url.origin}${decision.htmlPath}>; rel="canonical"`);
    return res;
  }
  appendVary(res.headers, 'Accept');
  // A serve-markdown request lands here only when the twin is missing, so it gets no alternate.
  const isHtml = (res.headers.get('Content-Type') ?? '').includes('text/html');
  if (decision.kind === 'html' && upstream.ok && isHtml) {
    res.headers.append(
      'Link',
      `<${url.origin}${decision.markdownPath}>; rel="alternate"; type="text/markdown"`,
    );
  }
  return res;
};
