import type { GatewayMessageCreateDispatchData } from "discord-api-types/v10";
import type { ConnectorConfig, InvocationContext } from "./config.ts";

export function selectPolicy(
  config: Pick<ConnectorConfig, "policies">,
  { member, channel, parent, guild }: Pick<InvocationContext, "member" | "channel" | "guild"> & { parent?: string },
): { policy?: string; channel: boolean } {
  const assigned = guild
    ? config.policies.channels[channel] ?? (parent ? config.policies.channels[parent] : undefined)
    : undefined;
  return {
    policy: assigned ?? config.policies.members[member] ?? (guild ? config.policies.guilds[guild] : undefined),
    channel: assigned !== undefined,
  };
}

export function route(
  config: ConnectorConfig,
  message: GatewayMessageCreateDispatchData,
  selected: ReturnType<typeof selectPolicy>,
  parent?: string,
) {
  const mention = new RegExp(`<@!?${config.identity.bot}>`);
  if (
    message.guild_id && !selected.channel &&
    (!message.mentions.some((user) => user.id === config.identity.bot) || !mention.test(message.content))
  ) return null;
  const input = message.content.replace(mention, "").trim();
  return selected.policy && (input || config.agents[selected.policy].images &&
        message.attachments.some((attachment) => attachment.content_type?.startsWith("image/")))
    ? { input, createThread: selected.channel && parent === undefined }
    : null;
}
