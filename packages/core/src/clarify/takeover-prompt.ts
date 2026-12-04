// The text a clarify is presented as, for surfaces that can only render text.
//
// D3 (plan/phases/stealth-browsing-and-takeover.md) — a `browser_takeover`
// clarify is not a question, and a channel cannot answer it: the browser being
// handed over is open on the machine running Ethos, and the hand-back button
// lives in the web chat. So Telegram / Slack / Discord / WhatsApp render one
// sentence that says where the agent is stuck and where to go, instead of a
// prompt that looks answerable in the chat it arrived in.
//
// One function rather than four copies of the same sentence: the wording is a
// contract with the user, and four surfaces drifting apart on it is exactly the
// kind of divergence that makes a takeover unrecoverable on the third channel.

import type { PendingClarify } from '@ethosagent/types';

/**
 * The prompt body for a row, on a text surface. An ordinary question is its own
 * question — unchanged, which is why every call site can pass every row through
 * this without special-casing.
 */
export function clarifyPromptText(row: PendingClarify): string {
  // Absent `kind` means `question` (rows written before D3, and every ordinary
  // clarify since).
  const kind = row.kind ?? 'question';
  if (kind === 'question') return row.question;

  if (kind === 'desktop_takeover') {
    const open = row.meta?.handbackUrl
      ? `open the web chat to take over the desktop: ${row.meta.handbackUrl}`
      : 'open the web chat to take over the desktop';
    return `${row.question} — the desktop is running on the machine running Ethos; ${open}`;
  }

  const host = hostOf(row.meta?.url);
  const where = host ? ` at ${host}` : '';
  const link = row.meta?.handbackUrl;
  const handback = link
    ? `open the web chat to hand back: ${link}`
    : 'open the web chat to hand back';
  return `I'm stuck on a login${where} — the browser window is open on the machine running Ethos; ${handback}`;
}

/**
 * The hand-back address for a deployment whose web UI is reachable at
 * `webBaseUrl` (`EthosConfig.webBaseUrl`, itself `ETHOS_PUBLIC_URL` first).
 * `/chat` is the web app's own permanent chat entry point, so this names a
 * page that exists rather than inventing a per-session deep link: a row's
 * `sessionId` is a session KEY (`telegram:12345`) on every channel surface,
 * and the web router resolves `?session=` against web session ids, so a
 * composed deep link would 404 exactly the user it was built for.
 *
 * Returns undefined when nothing is configured, or when the configured value
 * is not an absolute http(s) URL. The text form then degrades to naming the
 * web chat without a link — honest, and unchanged from a deployment that
 * never set the key. Never guess a scheme, host or port.
 */
export function handbackUrlFor(webBaseUrl: string | undefined): string | undefined {
  return webPageUrlFor(webBaseUrl, '/chat');
}

/**
 * An address under the deployment's web UI (`webBaseUrl`), with the same
 * refusal rule as {@link handbackUrlFor}: undefined unless `webBaseUrl` is an
 * absolute http(s) URL, never a guessed scheme, host or port. `path` must
 * start with `/`; a path prefix on `webBaseUrl` is kept. The gateway's
 * plugin-credential link (`/plugins?pluginId=…&key=…`, openclaw-9.5 item 1) is
 * the second caller; `handbackUrlFor` is this with `/chat`.
 */
export function webPageUrlFor(webBaseUrl: string | undefined, path: string): string | undefined {
  if (!webBaseUrl) return undefined;
  let base: URL;
  try {
    base = new URL(webBaseUrl);
  } catch {
    return undefined;
  }
  if (base.protocol !== 'http:' && base.protocol !== 'https:') return undefined;
  // `webBaseUrl` may carry a path prefix (the origin check in web-api's
  // rpc-origin allows one); keep it, drop only a trailing slash.
  return `${base.origin}${base.pathname.replace(/\/+$/, '')}${path}`;
}

/** The host of a URL, or undefined when there isn't one worth naming. */
function hostOf(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    const host = new URL(url).host;
    return host.length > 0 ? host : undefined;
  } catch {
    return undefined;
  }
}
