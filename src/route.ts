import type { Message } from "discord.js";
import type { ConnectorConfig } from "./config.ts";

export type RoutedRequest = Readonly<{
  policy: string;
  input: string;
  createThread: boolean;
}>;

export function selectPolicy(
  config: Pick<ConnectorConfig, "policies">,
  member: string,
  channel: string,
  parent: string | undefined,
  guild: string | undefined,
): { policy?: string; channel: boolean } {
  if (!guild) return { policy: config.policies.members[member], channel: false };
  const channelPolicy = config.policies.channels[channel] ?? (parent ? config.policies.channels[parent] : undefined);
  if (channelPolicy) return { policy: channelPolicy, channel: true };
  return { policy: config.policies.members[member] ?? config.policies.guilds[guild], channel: false };
}

export function route(config: ConnectorConfig, message: Message): RoutedRequest | null {
  if (message.author.bot || message.webhookId !== null) return null;
  const parent = message.channel.isThread() ? message.channel.parentId ?? undefined : undefined;
  const selected = selectPolicy(config, message.author.id, message.channelId, parent, message.guildId ?? undefined);
  const mention = new RegExp(`<@!?${config.identity.bot}>`);
  if (
    message.guildId && !selected.channel &&
    (!message.mentions.users.has(config.identity.bot) || !mention.test(message.content))
  ) return null;
  const input = message.content.replace(mention, "").trim();
  return selected.policy &&
      (input || config.agents[selected.policy].images &&
          message.attachments.some((attachment) => attachment.contentType?.startsWith("image/")))
    ? { policy: selected.policy, input, createThread: selected.channel && parent === undefined }
    : null;
}
