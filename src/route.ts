import type { GatewayMessageCreateDispatchData } from "discord-api-types/v10";
import type { ConnectorConfig, InvocationContext } from "./config.ts";

export function selectPolicy(
  config: Pick<ConnectorConfig, "routes">,
  { member, channel, parent, guild }: Pick<InvocationContext, "member" | "channel" | "guild"> & { parent?: string },
): { policy?: string; channel: boolean } {
  const assigned = guild
    ? config.routes.channels[channel] ?? (parent ? config.routes.channels[parent] : undefined)
    : undefined;
  return {
    policy: assigned ?? config.routes.members[member] ?? (guild ? config.routes.guilds[guild] : undefined),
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
  const attachments = selected.policy && config.agents[selected.policy].images
    ? message.attachments.filter((attachment) => attachment.content_type?.startsWith("image/"))
    : [];
  return selected.policy && (input || attachments.length)
    ? { input, attachments, at: Date.parse(message.timestamp), createThread: selected.channel && parent === undefined }
    : null;
}
