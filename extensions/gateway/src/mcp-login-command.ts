// `/mcp login | code | cancel` gateway command, moved out of index.ts (size limit). Pure code move.
import type { InboundMessage, PlatformAdapter } from '@ethosagent/types';
import type { MessageDedupCache } from './dedup';
import type { GatewayBotConfig, GatewayConfig } from './gateway-config';
import { mcpSettlementText, senderIsOwner } from './gateway-pure';
import type { McpLoginPort } from './mcp-login-port';

/** What `handleMcpCommand` needs from `Gateway`, resolved for one message. */
export interface McpCommandDeps {
  readonly mcpLoginFor: GatewayConfig['mcpLoginFor'];
  /** `channel_filter.<platform>.ownerUserId` for the message's platform. */
  readonly ownerUserId: string | undefined;
  turnPersonalityFor(laneKey: string, bot: GatewayBotConfig): string | undefined;
  audienceFor(message: InboundMessage): string;
  /** One in-flight sign-in per lane, owned by the gateway. */
  readonly mcpFlows: Map<string, { flowId: string; port: McpLoginPort }>;
  readonly outboundDedup: Pick<MessageDedupCache, 'shouldSend'>;
}

/**
 * `/mcp login <server> | code <url> | cancel` (plan mcp-device-code-login §8.3).
 * Runs BEFORE the agent like `/allow`: no turn, no session row, nothing for the
 * LLM to read — pinned by `__tests__/mcp-login.test.ts` "/mcp messages never
 * reach the AgentLoop". The seven checks run in the plan's order and the first
 * failure answers and stops; nothing is started and no request is made before
 * all of them pass (D12), pinned by the refusal cases in the same file. Every
 * reply is an untracked, dedup-gated `adapter.send` (D17: no ledger
 * obligation, no quiet-hours or `/mute` hold) to the lane the owner wrote from.
 */
export async function handleMcpCommand(
  deps: McpCommandDeps,
  message: InboundMessage,
  adapter: PlatformAdapter,
  bot: GatewayBotConfig,
  laneKey: string,
  threadId: string | undefined,
  text: string,
): Promise<void> {
  const reply = (body: string): Promise<void> =>
    sendMcpReply(deps.outboundDedup, adapter, message.chatId, threadId, laneKey, body);
  const port = deps.mcpLoginFor?.(bot.botKey) ?? bot.mcpLogin;
  if (!port) return reply('MCP sign-in is not available on this gateway.');
  const personalityId = deps.turnPersonalityFor(laneKey, bot);
  if (personalityId === undefined) return reply('Sign in from the CLI for team bots.');
  const owner = deps.ownerUserId;
  if (owner === undefined || owner === '') {
    return reply(`Set channel_filter.${message.platform}.ownerUserId in config.yaml.`);
  }
  if (!senderIsOwner(message, owner)) return reply('Only the owner may sign in to MCP servers.');
  if (!message.isDm || deps.audienceFor(message) !== 'private') {
    return reply('Send /mcp login to me in a direct message.');
  }

  const parts = text.split(/\s+/);
  const sub = (parts[1] ?? '').toLowerCase();

  if (sub === 'cancel') {
    const flow = deps.mcpFlows.get(laneKey);
    if (!flow) return reply('No sign-in is waiting.');
    flow.port.cancel(flow.flowId); // the settlement callback answers
    return;
  }

  if (sub === 'code') {
    const flow = deps.mcpFlows.get(laneKey);
    if (!flow) return reply('No sign-in is waiting. Send /mcp login <server> first.');
    // Pasted text is passed through and never echoed back.
    const pasted = parts.slice(2).join(' ');
    const done = await flow.port.completePaste(flow.flowId, pasted);
    // Success: the settlement callback answers.
    if (!done.ok) {
      await reply(
        `✗ That address was not accepted (${done.code}). Paste it again, or send /mcp cancel.`,
      );
    }
    return;
  }

  const serverName = parts[2];
  if (sub !== 'login' || !serverName) {
    return reply('Usage: /mcp login <server> · /mcp code <address> · /mcp cancel');
  }
  if (!port.isAttached(serverName, personalityId)) {
    return reply(
      `'${serverName}' is not attached to ${personalityId}. Attach it first: ethos personality mcp ${personalityId} --attach ${serverName}.`,
    );
  }

  // One flow per lane: a second start would orphan the first (unreachable by /mcp cancel).
  if (deps.mcpFlows.has(laneKey)) {
    return reply('A sign-in is already waiting. Send /mcp cancel first.');
  }
  const started = await port.start({ serverName, personalityId });
  if (started.kind === 'refused') {
    return reply(
      `✗ Could not start sign-in for ${serverName}: ${started.code}.${started.detail ? ` ${started.detail}` : ''}`,
    );
  }
  deps.mcpFlows.set(laneKey, { flowId: started.flowId, port });
  port.onSettled(started.flowId, (s) => {
    if (deps.mcpFlows.get(laneKey)?.flowId === started.flowId) deps.mcpFlows.delete(laneKey);
    void reply(mcpSettlementText(s.status, serverName, personalityId));
  });
  const minutes = Math.max(1, Math.round((started.expiresAt - Date.now()) / 60_000));
  const tail = `Expires in ${minutes} min. If you did not just send /mcp login, ignore this message.`;
  if (started.kind === 'device') {
    await reply(
      `Sign in to ${serverName} for personality "${personalityId}"\n` +
        `Server: ${started.serverHost} · Authorization: ${started.authHost}\n` +
        `Open ${started.verificationUri} and enter ${started.userCode}\n${tail}`,
    );
  } else {
    await reply(
      `Sign in to ${serverName} for personality "${personalityId}"\n` +
        `Server: ${started.serverHost} · Authorization: ${started.authHost}\n` +
        `Open ${started.authorizeUrl}\nThen send: /mcp code <the address your browser ended on>\n${tail}`,
    );
  }
}

/** An untracked, dedup-gated send for `/mcp` replies (D17). Not held by quiet hours or `/mute`. */
async function sendMcpReply(
  outboundDedup: Pick<MessageDedupCache, 'shouldSend'>,
  adapter: PlatformAdapter,
  chatId: string,
  threadId: string | undefined,
  laneKey: string,
  body: string,
): Promise<void> {
  if (!outboundDedup.shouldSend(laneKey, body)) return;
  await adapter.send(chatId, { text: body, threadId }).catch(() => {});
}
