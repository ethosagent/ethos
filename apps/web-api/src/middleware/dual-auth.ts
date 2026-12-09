import { hashApiKey } from '@ethosagent/session-sqlite';
import { EthosError } from '@ethosagent/types';
import type { MiddlewareHandler } from 'hono';
import { getCookie } from 'hono/cookie';
import type { ApiKeyAuthStore, ApiKeyRecord } from './bearer-auth';
import type { CookieVerifier } from './cookie-verifier';

// Dual-auth middleware for the `/rpc/*` and `/sse/*` surfaces. Accepts
// EITHER a cookie (existing single-origin path) OR a bearer token (new
// API-key path for external Mission Controls). Cookie is checked first;
// bearer is the fallback. On success, sets `c.set('authMethod')` so
// downstream guards (e.g. the apiKeys namespace cookie-only gate) can
// distinguish.

export type AuthMethod = 'cookie' | 'bearer';

export interface DualAuthOptions {
  /** THE cookie check (session id OR raw token) — see ./cookie-verifier.ts. */
  verifyCookie: CookieVerifier;
  apiKeys: ApiKeyAuthStore;
  scopeForPath: (path: string) => string | null;
}

const AUTH_COOKIE = 'ethos_auth';
const BEARER_PREFIX = 'Bearer ';
const SECRET_PREFIX = 'sk-ethos-';
const TOUCH_THROTTLE_MS = 60_000;

// Sentinel "scope" for methods that live in a mapped namespace but must NOT be
// reachable via an API key (bearer) at all. These mutate personality config,
// and the `ApiKeyScope` enum deliberately has no `personalities:write` — such
// methods are cookie-only (the web UI). Mapping them here (rather than omitting
// them) keeps the drift test's subset invariant honest: EVERY router method in
// a mapped namespace has an explicit entry, and the gate below fails closed for
// every bearer key that resolves to this sentinel.
export const COOKIE_ONLY = 'cookie-only';

// Deliberately UNMAPPED namespaces fail closed for bearer keys (the
// "experimental" branch in `dualAuth`). `outbox` (Part 2) and `learning`
// (Part 4, L-T8) are left out on purpose: approving a publication, or a
// learned change that rewrites a skill or an Expression, is a human decision
// made in the web UI, never something an API key can do. `catalog` is left out
// for the same reason (unified-catalog D11): choosing third-party code or a
// remote service to install is a human decision, so `catalog.list` — and
// the `catalog.install` that Phase 3 adds — are cookie-only. Pinned by
// `__tests__/middleware/dual-auth-catalog.test.ts`.
export const SCOPE_MAP: Record<string, Record<string, string>> = {
  sessions: {
    list: 'sessions:read',
    get: 'sessions:read',
    messages: 'sessions:read',
    fork: 'sessions:write',
    rewind: 'sessions:write',
    delete: 'sessions:write',
    update: 'sessions:write',
    export: 'sessions:read',
    pin: 'sessions:write',
    unpin: 'sessions:write',
    contextAnatomy: 'sessions:read',
    compact: 'sessions:write',
    undoTurns: 'sessions:write',
  },
  // U3 — spend and tokens aggregated from session message rows: a read of
  // sessions, so it takes the same scope as `sessions.get`.
  usage: { summary: 'sessions:read' },
  chat: { send: 'chat:send', abort: 'chat:send', steer: 'chat:send', endIncognito: COOKIE_ONLY },
  personalities: {
    list: 'personalities:read',
    get: 'personalities:read',
    characterSheet: 'personalities:read',
    renderers: 'personalities:read',
    skillsList: 'personalities:read',
    skillsGet: 'personalities:read',
    livingSoul: 'personalities:read',
    // M-T9 — the MCP export section. Bearer-reachable, which is why its output
    // carries key prefixes and never a secret (`McpExportViewSchema`).
    mcpExport: 'personalities:read',
    skillCandidatesList: 'personalities:read',
    // Mutating / config-writing methods — cookie-only (no bearer scope grants them).
    create: COOKIE_ONLY,
    update: COOKIE_ONLY,
    delete: COOKIE_ONLY,
    duplicate: COOKIE_ONLY,
    skillsCreate: COOKIE_ONLY,
    skillsUpdate: COOKIE_ONLY,
    skillsDelete: COOKIE_ONLY,
    skillsImportGlobal: COOKIE_ONLY,
    mcpSetToken: COOKIE_ONLY,
    mcpDeleteToken: COOKIE_ONLY,
    proposeExpression: COOKIE_ONLY,
    applyExpression: COOKIE_ONLY,
    revertExpression: COOKIE_ONLY,
    proposeSoulSplit: COOKIE_ONLY,
    skillCandidateApprove: COOKIE_ONLY,
    skillCandidateReject: COOKIE_ONLY,
  },
  memory: {
    list: 'memory:read',
    get: 'memory:read',
    write: 'memory:write',
    listUsers: 'memory:read',
    history: 'memory:read',
    historyBlob: 'memory:read',
    restore: 'memory:write',
    pendingList: 'memory:read',
    pendingApprove: 'memory:write',
    pendingReject: 'memory:write',
  },
  // plan share-links D12: a bearer key (or a prompt-injected agent holding one) must never
  // publish a link. Every method is COOKIE_ONLY; `/rpc/shares/*` also mounts
  // `cookieOnlyGuard` (routes/index.ts). Pinned by __tests__/middleware/apikeys-auth-bypass.test.ts.
  shares: {
    preview: COOKIE_ONLY,
    create: COOKIE_ONLY,
    list: COOKIE_ONLY,
    revoke: COOKIE_ONLY,
  },
  tools: {
    approve: 'tools:approve',
    deny: 'tools:approve',
    catalog: 'tools:approve',
    detail: 'tools:approve',
    // `test` can really EXECUTE a tool (read-only ones, per the capability
    // gate in `services/tool-inspection`). An API key is not a licence to make
    // this deployment run things — cookie-only.
    test: COOKIE_ONLY,
  },
  // plan missions Task 5.5 (the mobile remote must not be blind): a key may read missions and make
  // the four narrow owner taps. Everything that creates, starts, widens or reconfigures stays
  // cookie-only: charterSave is the widen path (D16). Pinned by
  // __tests__/routes/missions-bearer-scope.test.ts and __tests__/middleware/scope-map-drift.test.ts.
  missions: {
    list: 'missions:read',
    get: 'missions:read',
    timeline: 'missions:read',
    live: 'missions:read',
    reports: 'missions:read',
    questions: 'missions:read',
    answerQuestion: 'missions:write',
    pause: 'missions:write',
    resume: 'missions:write',
    undo: 'missions:write',
    // Re-lands work the owner took back: the owner's cookie session only, like promote.
    redo: COOKIE_ONLY,
    activate: COOKIE_ONLY,
    stop: COOKIE_ONLY,
    ideaDecide: COOKIE_ONLY,
    charterSave: COOKIE_ONLY,
    settings: COOKIE_ONLY,
    settingsSave: COOKIE_ONLY,
    preflight: COOKIE_ONLY,
    promote: COOKIE_ONLY,
    demote: COOKIE_ONLY,
    resumeClass: COOKIE_ONLY,
  },
};

export function resolveScope(rpcPath: string): string | null {
  const dotIdx = rpcPath.indexOf('.');
  if (dotIdx < 0) return null;
  const ns = rpcPath.slice(0, dotIdx);
  const method = rpcPath.slice(dotIdx + 1);
  const nsMap = SCOPE_MAP[ns];
  if (!nsMap) return null;
  return nsMap[method] ?? null;
}

export interface VerifyBearerOptions {
  /** The raw `Authorization` header value. */
  header: string;
  /** The request's `Origin` header, checked against the key's `allowedOrigins`. */
  origin: string | undefined;
  apiKeys: ApiKeyAuthStore;
  /**
   * The scope this request needs: a scope name or `COOKIE_ONLY` (always
   * refused). A thunk is resolved only AFTER the key itself checks out, so a
   * caller's own route refusals (thrown from it) rank below "your key is bad"
   * — the order `dualAuth` has always had.
   */
  requiredScope: string | (() => string);
  /** `touchLastUsed` throttle state — one map per mounted surface. */
  lastTouchAt: Map<string, number>;
}

/**
 * sha256 of the `sk-ethos-` secret in an `Authorization: Bearer` header, or
 * null. Same hash `findByHash` reads.
 */
export function hashBearerHeader(header: string): string | null {
  if (!header.startsWith(BEARER_PREFIX)) return null;
  const secret = header.slice(BEARER_PREFIX.length).trim();
  if (!secret.startsWith(SECRET_PREFIX)) return null;
  return hashApiKey(secret);
}

/**
 * THE bearer API-key check outside `/v1/*`. Two callers, one enforcer:
 * `dualAuth` below (RPC and SSE) and the node-socket upgrade. In order: the
 * Bearer scheme, the `sk-ethos-` prefix, the key row by `hashApiKey`
 * (`SqliteApiKeyStore.findByHash` returns no revoked row, `revoked_at IS
 * NULL`; `revokedAt` is re-checked here for any other store), the key's
 * `allowedOrigins`, the scope, then a throttled `touchLastUsed`. Throws an
 * `EthosError` coded UNAUTHORIZED (the credential is bad) or FORBIDDEN (it is
 * good, but not for this). Pinned by ../__tests__/middleware/verify-bearer.test.ts.
 */
export async function verifyBearer(opts: VerifyBearerOptions): Promise<ApiKeyRecord> {
  const { header, origin } = opts;
  if (!header.startsWith(BEARER_PREFIX)) {
    throw new EthosError({
      code: 'UNAUTHORIZED',
      cause: 'Authorization header must use the Bearer scheme.',
      action: 'Use `Authorization: Bearer sk-ethos-...`.',
    });
  }

  const secret = header.slice(BEARER_PREFIX.length).trim();
  if (!secret.startsWith(SECRET_PREFIX)) {
    throw new EthosError({
      code: 'UNAUTHORIZED',
      cause: 'API key must start with `sk-ethos-`.',
      action: 'Create a key from the Ethos Settings page.',
    });
  }

  const record = await opts.apiKeys.findByHash(hashApiKey(secret));
  if (!record || record.revokedAt) {
    throw new EthosError({
      code: 'UNAUTHORIZED',
      cause: 'API key is invalid or has been revoked.',
      action: 'Check the key, or mint a new one from the Settings page.',
    });
  }

  if (record.allowedOrigins.length > 0) {
    if (!origin) {
      throw new EthosError({
        code: 'FORBIDDEN',
        cause: 'This API key requires an Origin header but none was provided.',
        action: 'Include the Origin header in your request, or remove allowedOrigins from the key.',
      });
    }
    if (!record.allowedOrigins.includes(origin)) {
      throw new EthosError({
        code: 'FORBIDDEN',
        cause: `Origin "${origin}" is not in the allowedOrigins list for this API key.`,
        action: "Add this origin to the key's allowedOrigins, or use the correct key.",
      });
    }
  }

  const requiredScope =
    typeof opts.requiredScope === 'function' ? opts.requiredScope() : opts.requiredScope;
  if (requiredScope === COOKIE_ONLY) {
    throw new EthosError({
      code: 'FORBIDDEN',
      cause: 'This surface requires cookie authentication and is not accessible via API key.',
      action: 'Use cookie auth (the Ethos web UI).',
    });
  }
  if (!record.scopes.includes(requiredScope)) {
    throw new EthosError({
      code: 'FORBIDDEN',
      cause: `API key is missing required scope "${requiredScope}".`,
      action: `Create a key with the "${requiredScope}" scope.`,
    });
  }

  const now = Date.now();
  const previous = opts.lastTouchAt.get(record.id) ?? 0;
  if (now - previous >= TOUCH_THROTTLE_MS) {
    opts.lastTouchAt.set(record.id, now);
    try {
      await opts.apiKeys.touchLastUsed(record.id);
    } catch {
      // `last_used` is a display hint for the Settings list; failing to bump
      // it must not refuse a request whose key already checked out.
    }
  }
  return record;
}

export function dualAuth(opts: DualAuthOptions): MiddlewareHandler {
  const lastTouchAt = new Map<string, number>();

  return async (c, next) => {
    const cookie = getCookie(c, AUTH_COOKIE);
    if (cookie) {
      const ok = await opts.verifyCookie(cookie);
      if (ok) {
        c.set('authMethod', 'cookie' as AuthMethod);
        return next();
      }
    }

    const header = c.req.header('authorization') ?? c.req.header('Authorization');
    if (!header) {
      throw new EthosError({
        code: 'UNAUTHORIZED',
        cause: 'Missing authentication — provide a cookie or Authorization: Bearer header.',
        action: 'Visit the URL printed by `ethos serve` to sign in, or use an API key.',
      });
    }

    const record = await verifyBearer({
      header,
      origin: c.req.header('origin'),
      apiKeys: opts.apiKeys,
      lastTouchAt,
      requiredScope: () => {
        // oRPC URL paths use `/` (e.g. `/rpc/sessions/list`), but the SCOPE_MAP
        // and `resolveScope` are keyed on dot notation (`sessions.list`).
        // Normalize before lookup so the scope + experimental gate fire on the
        // namespace, not on the whole "sessions/list" string.
        const rpcPath = c.req.path
          .replace(/^\/rpc\//, '')
          .replace(/^\/sse\//, '')
          .replace(/\//g, '.')
          .replace(/[./]+$/, '');

        // Defense-in-depth: apiKeys namespace is always cookie-only
        if (rpcPath.startsWith('apiKeys')) {
          throw new EthosError({
            code: 'FORBIDDEN',
            cause: 'The apiKeys namespace requires cookie authentication.',
            action: 'Use the Ethos web UI to manage API keys.',
          });
        }

        // SSE session streams carry the session id as a path param, not an RPC
        // method: `/sse/sessions/<id>` normalizes to `sessions.<id>`, which has no
        // SCOPE_MAP entry. Treat any session stream as a read of that session so it
        // requires `sessions:read` (and doesn't fail closed as an "unmapped method").
        if (c.req.path.startsWith('/sse/sessions/')) return 'sessions:read';
        // A mission's live stream (`/sse/missions/<id>/live`, routes/mission-sse.ts) is the same read
        // as `missions.live`. Pinned by __tests__/routes/missions-bearer-scope.test.ts.
        if (c.req.path.startsWith('/sse/missions/')) return 'missions:read';

        const requiredScope = opts.scopeForPath(rpcPath);
        if (requiredScope === COOKIE_ONLY) {
          throw new EthosError({
            code: 'FORBIDDEN',
            cause: `Method "${rpcPath}" requires cookie authentication and is not accessible via API key.`,
            action: 'Use cookie auth (the Ethos web UI) for this method.',
          });
        }
        if (requiredScope) return requiredScope;
        // No scope resolved. FAIL CLOSED (WEB-001): a known namespace with an
        // unmapped method previously fell through with NO scope enforced. Now it
        // is rejected — mapping a new method is a conscious decision, not an
        // accidental open door. Experimental (unmapped) namespaces keep their
        // dedicated message.
        const dotIdx = rpcPath.indexOf('.');
        const ns = dotIdx > 0 ? rpcPath.slice(0, dotIdx) : rpcPath;
        if (SCOPE_MAP[ns]) {
          throw new EthosError({
            code: 'FORBIDDEN',
            cause: `Method "${rpcPath}" is not mapped to a scope and is not accessible via API key.`,
            action: 'Use cookie auth (the Ethos web UI), or map this method to a scope.',
          });
        }
        throw new EthosError({
          code: 'FORBIDDEN',
          cause: `Namespace "${ns}" is experimental and not accessible via API key.`,
          action: 'Use cookie auth (the Ethos web UI) for experimental namespaces.',
        });
      },
    });

    c.set('apiKey', record);
    c.set('authMethod', 'bearer' as AuthMethod);
    await next();
  };
}

export function cookieOnlyGuard(): MiddlewareHandler {
  return async (c, next) => {
    const method = c.get('authMethod') as AuthMethod | undefined;
    if (method === 'bearer') {
      throw new EthosError({
        code: 'FORBIDDEN',
        cause:
          'This endpoint requires cookie authentication — bearer tokens cannot manage API keys.',
        action: 'Use the Ethos web UI to manage API keys.',
      });
    }
    return next();
  };
}

declare module 'hono' {
  interface ContextVariableMap {
    authMethod: AuthMethod;
  }
}
