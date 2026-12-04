// Inbound-spool and delivery-sweep defaults, moved out of gateway-pure.ts.
// gateway-pure.ts re-exports every name here; nothing holds mutable state.

/** Inbound-spool defaults (plan reach-and-containment D2-7, D2-9, §2.6). */
export const SPOOL_DEFAULT_MAX_ATTEMPTS = 3;

export const SPOOL_DEFAULT_MAX_REPLAY_AGE_MS = 24 * 60 * 60 * 1000;

export const SPOOL_DEFAULT_REPLAY_INTERVAL_MS = 60_000;

/** Default period of {@link Gateway.startDeliverySweep}'s timer. */
export const DELIVERY_SWEEP_DEFAULT_INTERVAL_MS = 60_000;

/**
 * A timer tick skips `pending` rows younger than this. Every reply path writes
 * its obligation BEFORE the platform call (`beginDelivery`), so a young
 * `pending` row may be a send still in flight — here or in a peer sharing the
 * ledger — and redelivering it would double-send. The boot sweep has no live
 * sends to collide with and takes every row.
 *
 * Age is only the PEER guard. A send in THIS process is skipped for as long as
 * it runs, however long that is (`isDeliveryInFlight` in `./delivery`, checked
 * in `sweepDeliveriesOnce`). Limitation: a peer process sharing the ledger file
 * whose send outlasts this grace can still be redelivered here — live sends do
 * not claim their row, so nothing in the ledger says "in flight". One gateway
 * per state dir (`acquireGatewayLock`, packages/wiring/src/gateway-lock.ts)
 * makes such a peer an unusual deployment, not the default one.
 */
export const DELIVERY_SWEEP_MIN_AGE_MS = 60_000;

/**
 * A `redelivering` claim older than this is stranded (its claimant died
 * mid-send) and goes back to `pending` at the top of each sweep
 * (`DeliveryLedger.reclaimStaleClaims`). A claim spans one adapter call.
 */
export const DELIVERY_CLAIM_STALE_MS = 5 * 60_000;

/**
 * Redelivery backoff (`deliveryRetryDelayMs`, applied in
 * `sweepDeliveriesOnce`): after the Nth refused redelivery the row is not due
 * again for `min(BASE * 2^(N-1), MAX)`, ±20% jitter — 1m, 2m, 4m … 32m, then
 * 1h. Before this a refused row was re-sent on every tick until `abandonStale`,
 * days later.
 */
const DELIVERY_RETRY_BASE_MS = 60_000;

const DELIVERY_RETRY_MAX_MS = 60 * 60_000;

/**
 * Refused redeliveries after which a row is `abandoned` rather than retried
 * again (`GatewayConfig.deliveryMaxAttempts`). With the schedule above, ten
 * attempts span roughly four hours.
 */
export const DELIVERY_DEFAULT_MAX_ATTEMPTS = 10;

/** The delay before a row refused `attempts` times is due again, jittered so
 *  rows that failed together do not retry together. */
export function deliveryRetryDelayMs(attempts: number): number {
  const base = Math.min(
    DELIVERY_RETRY_BASE_MS * 2 ** Math.max(0, attempts - 1),
    DELIVERY_RETRY_MAX_MS,
  );
  return Math.round(base * (0.8 + 0.4 * Math.random()));
}
