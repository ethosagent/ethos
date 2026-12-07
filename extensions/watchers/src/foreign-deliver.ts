import type { WatcherDeliverTarget, WatcherDeliveryGate, WatcherOwner } from './index';

/**
 * True when `target` would publish a gated personality's watcher output to a
 * third party. The one predicate behind both the creation refusal
 * (`watcher_create`) and the delivery-time hold (`WatcherManager.dispatchChange`).
 *
 * The two exempt destinations are the ones the `send_message` gate exempts: the
 * creating turn's own chat is the conversation, and the operator's own chat is
 * the person who would be approving.
 */
export function isForeignDeliverForGatedOwner(
  gate: WatcherDeliveryGate,
  owner: WatcherOwner,
  target: WatcherDeliverTarget,
): boolean {
  if (!gate.gates(owner.personalityId, target.platform)) return false;
  if (owner.origin !== undefined && `${target.platform}:${target.chatId}` === owner.origin) {
    return false;
  }
  return target.chatId !== gate.ownerTarget(target.platform);
}
