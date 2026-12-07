/**
 * The key behind a bearer call, recorded in the audit row (MSN-001); `undefined` for the cookie.
 * Pinned by `__tests__/routes/missions-bearer-via.test.ts`.
 */
export function viaOf(context: unknown): { keyId: string } | undefined {
  const c = context as { _authMethod?: unknown; _apiKeyId?: unknown };
  return c._authMethod === 'bearer' ? { keyId: String(c._apiKeyId ?? 'unknown') } : undefined;
}
