// The pickers behind `evalSuite.alert.origin` (plan 02 F6, decision U22). The platform list and each
// platform's bot list are the Communications queries (`rpc.platforms.list`,
// `rpc.platforms.bots{List}Telegram|Slack|WhatsApp`): the platforms the operator has actually
// configured, not a hardcoded roster.

import type { PlatformStatus } from '@ethosagent/web-contracts';
import type { EvalOriginFormValues } from './eval-suite-form';

export interface PickerOption {
  value: string;
  label: string;
}

/** What one platform's bot query said. `bots: null` = not loaded, or the platform has no bot list. */
export interface PlatformBots {
  bots: readonly string[] | null;
}

/** Platforms with a bot roster. Discord and email have none: their destination is the chat id alone. */
export const BOT_PLATFORMS: readonly string[] = ['telegram', 'slack', 'whatsapp'];

/**
 * "None" first, then every configured platform. A stored platform that is no longer configured stays
 * in the list, labelled, so opening the page never silently swaps it. `platforms` is undefined while
 * the query loads: the stored platform is then shown plainly rather than called unconfigured.
 */
export function platformOptions(
  platforms: readonly PlatformStatus[] | undefined,
  current: string,
): PickerOption[] {
  const configured = (platforms ?? []).filter((p) => p.configured).map((p) => p.id as string);
  const options: PickerOption[] = [
    { value: '', label: 'None' },
    ...configured.map((id) => ({ value: id, label: id })),
  ];
  if (current && !configured.includes(current)) {
    options.push({
      value: current,
      label: platforms ? `${current} (not configured)` : current,
    });
  }
  return options;
}

/**
 * The bots of the chosen platform, plus a stored bot key that is not among them, labelled. `bots` is
 * null while the list loads (or the platform has none): the stored key is then shown plainly.
 */
export function botOptions(bots: readonly string[] | null, current: string): PickerOption[] {
  const options = (bots ?? []).map((b) => ({ value: b, label: b }));
  if (current && !(bots ?? []).includes(current)) {
    options.push({ value: current, label: bots ? `${current} (not a configured bot)` : current });
  }
  return options;
}

/**
 * Field-level validation, in the order the operator fills the fields in. `bots` is null while the
 * platform's list has not loaded (or the platform has none to load): membership is then not checked
 * rather than guessed, since a false refusal on a slow query is worse than the server's own check at
 * delivery time (`assertBotOnPlatform`, apps/ethos/src/lib/cron-deliver.ts).
 */
export function originErrors(
  origin: EvalOriginFormValues,
  bots: readonly string[] | null,
): { chatId?: string; botKey?: string } {
  const platform = origin.platform.trim();
  if (!platform) return {};
  const errors: { chatId?: string; botKey?: string } = {};
  if (!origin.chatId.trim()) errors.chatId = 'A platform needs a chat id.';
  const botKey = origin.botKey.trim();
  if (bots) {
    if (botKey && !bots.includes(botKey)) {
      errors.botKey = `"${botKey}" is not one of ${platform}'s bots.`;
    } else if (!botKey && bots.length > 1) {
      errors.botKey = `${platform} has several bots; pick the one that delivers.`;
    }
  }
  return errors;
}
