import type { GatewayMessageCreateDispatchData } from "discord-api-types/v10";
import type { ConnectorConfig, Deployment, InvocationContext } from "../config.ts";

export function selectPolicy(
  config: Pick<Deployment, "routes">,
  { member, channel, parent, guild }: Pick<InvocationContext, "member" | "channel" | "guild" | "parent">,
) {
  const assigned = guild
    ? config.routes.channels[channel]?.profile ?? (parent ? config.routes.channels[parent]?.profile : undefined)
    : undefined;
  const membership = config.routes.members[member];
  const policy = assigned ?? membership?.profile ?? (guild ? config.routes.guilds[guild] : undefined);
  return {
    policy,
    execute: membership?.profile === policy ? membership?.execute : undefined,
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
  const attachments = config.definition.imports.discord?.images
    ? message.attachments.filter((attachment) => attachment.content_type?.startsWith("image/"))
    : [];
  return selected.policy && (input || attachments.length)
    ? { input, attachments, at: Date.parse(message.timestamp), createThread: selected.channel && parent === undefined }
    : null;
}
