import { WebSocketManager, WebSocketShardEvents, WebSocketShardStatus } from "@discordjs/ws";
import {
  type APIChatInputApplicationCommandInteraction,
  ApplicationCommandType,
  ChannelType,
  GatewayDispatchEvents,
  GatewayIntentBits,
  type GatewayMessageCreateDispatchData,
  InteractionType,
  MessageFlags,
} from "discord-api-types/v10";
import type { DiscordCredential } from "../credentials/discord.ts";
import type { Source } from "../config.ts";
import { diagnostic, formatDiagnostic } from "../process.ts";
import type { Host } from "../host.ts";
import { deriveThreadTitle, formatOutput } from "./format.ts";
import { DiscordState } from "./state.ts";

export async function runConnector(
  handle: string,
  credential: DiscordCredential,
  host: Host,
  commands: ReadonlySet<string>,
) {
  const api = await host.api(handle);
  const state = new DiscordState();
  const gateway = new WebSocketManager({
    token: credential.token,
    rest: api.rest,
    intents: GatewayIntentBits.Guilds | GatewayIntentBits.GuildMessages | GatewayIntentBits.DirectMessages |
      GatewayIntentBits.MessageContent,
  });
  const parents = new Map<string, string | null>();
  const receive = async (
    source: GatewayMessageCreateDispatchData | APIChatInputApplicationCommandInteraction,
    shardId: number,
  ): Promise<string> => {
    const command = "token" in source;
    if (
      !command && (source.webhook_id || source.author.id === credential.bot ||
        source.author.bot && !source.mentions.some((user) => user.id === credential.bot))
    ) return "";
    if ((await gateway.fetchStatus()).get(shardId) !== WebSocketShardStatus.Ready) {
      throw new Error("Discord is reconnecting");
    }
    let channel = command ? source.channel?.id : source.channel_id;
    if (!channel) throw new Error("A channel is required");
    const member = command ? (source.member?.user ?? source.user!).id : source.author.id;
    const mention = new RegExp(`<@!?${credential.bot}>`);
    const args: Record<string, string | number | boolean> = command
      ? Object.fromEntries(
        (source.data.options ?? []).flatMap((option) => "value" in option ? [[option.name, option.value]] : []),
      )
      : {};
    const text = command
      ? typeof args.prompt === "string" ? args.prompt : ""
      : source.content.replace(mention, "").trim();
    if (!command && !text) return "";
    if (source.guild_id && !parents.has(channel)) {
      const info = await api.channels.get(channel, { signal: host.signal });
      parents.set(
        channel,
        [ChannelType.AnnouncementThread, ChannelType.PublicThread, ChannelType.PrivateThread].includes(info.type) &&
          "parent_id" in info
          ? info.parent_id!
          : null,
      );
    }
    const roles = source.guild_id
      ? (await api.guilds.getMember(source.guild_id, member, { signal: host.signal })).roles
      : [];
    const input: Source = {
      platform: "discord",
      connector: handle,
      subject: { handle: `discord:user:${member}`, roles },
      resource: {
        application: credential.application,
        channel,
        parent: parents.get(channel) ?? null,
        guild: source.guild_id ?? null,
        conversation: `${credential.application}:${channel}`,
      },
      event: {
        id: `${command ? "interaction" : "message"}:${credential.application}:${source.id}`,
        dm: !source.guild_id,
        mentioned: !command && source.mentions.some((user) => user.id === credential.bot) &&
          mention.test(source.content),
        command: command ? { name: source.data.name, arguments: args } : null,
      },
      requested_policy: typeof args.policy === "string" ? args.policy : null,
    };
    let decision = await host.policy.select(input, host.signal);
    if (!decision) return "No policy authorizes this invocation.";
    if (decision.settings.handle !== handle) throw new Error("Route selected another agent's Discord connection");
    if (!state.begin(input.event.id)) return "This event was already handled; it was not repeated.";
    const budget = { messages: 0 };
    try {
      if (!command && decision.route === "channel" && !input.resource.parent) {
        await host.authorize(decision, input, { kind: "thread", channel }, host.signal);
        const original = await api.channels.getMessage(channel, source.id, { signal: host.signal });
        const parent = channel;
        channel = original.flags && original.flags & MessageFlags.HasThread
          ? original.id
          : state.thread(input.event.id) ?? (await api.channels.createThread(
            channel,
            { name: deriveThreadTitle(text), auto_archive_duration: 60 },
            source.id,
            { signal: host.signal },
          )).id;
        state.thread(input.event.id, channel);
        parents.set(channel, parent);
        input.resource = { ...input.resource, channel, parent, conversation: `${credential.application}:${channel}` };
        const selected = await host.policy.select(input, host.signal);
        if (!selected || selected.policy !== decision.policy || selected.settings.handle !== handle) {
          throw new Error("Thread placement changed the selected policy");
        }
        decision = selected;
      }
      const selected = decision;
      const emit = (output: unknown, signal: AbortSignal) =>
        state.send(
          api,
          channel,
          formatOutput(output),
          selected.settings.limits,
          budget,
          () => host.authorize(selected, input, { kind: "output", channel }, signal),
          signal,
        );
      const result = await host.invoke(selected, input, new TextEncoder().encode(text), emit);
      if (result !== null) {
        await emit(
          { type: "response", text: typeof result === "string" ? result : JSON.stringify(result) },
          host.signal,
        );
      }
      return "Completed. Results were posted to the conversation.";
    } catch (error) {
      const failure = diagnostic(error);
      console.error(formatDiagnostic(failure));
      const content = `Request failed: ${formatDiagnostic(failure, false)}`.slice(0, 1700);
      if (command) return content;
      const selected = decision;
      try {
        await state.send(
          api,
          channel,
          content,
          selected.settings.limits,
          budget,
          () => host.authorize(selected, input, { kind: "output", channel }, host.signal),
          host.signal,
        );
      } catch (deliveryError) {
        console.error(formatDiagnostic(diagnostic(deliveryError)));
      }
      return "";
    }
  };
  gateway.on(WebSocketShardEvents.Dispatch, async (packet, shardId) => {
    try {
      switch (packet.t) {
        case GatewayDispatchEvents.GuildCreate:
          for (const channel of packet.d.channels) parents.set(channel.id, null);
          for (const thread of packet.d.threads ?? []) if (thread.parent_id) parents.set(thread.id, thread.parent_id);
          break;
        case GatewayDispatchEvents.ThreadCreate:
        case GatewayDispatchEvents.ThreadUpdate:
          if (packet.d.parent_id) parents.set(packet.d.id, packet.d.parent_id);
          break;
        case GatewayDispatchEvents.ChannelUpdate:
        case GatewayDispatchEvents.ChannelDelete:
        case GatewayDispatchEvents.ThreadDelete:
          parents.delete(packet.d.id);
          break;
        case GatewayDispatchEvents.GuildDelete:
        case GatewayDispatchEvents.ThreadListSync:
          parents.clear();
          break;
        case GatewayDispatchEvents.MessageCreate:
          await receive(packet.d, shardId);
          break;
        case GatewayDispatchEvents.InteractionCreate: {
          const source = packet.d;
          if (
            source.type !== InteractionType.ApplicationCommand ||
            source.data.type !== ApplicationCommandType.ChatInput || !commands.has(source.data.name)
          ) break;
          await api.interactions.defer(source.id, source.token, { flags: MessageFlags.Ephemeral });
          let content: string;
          try {
            content = await receive(source as APIChatInputApplicationCommandInteraction, shardId);
          } catch (error) {
            console.error(formatDiagnostic(diagnostic(error)));
            content = "Request failed before invocation. See the service log.";
          }
          await api.interactions.editReply(source.application_id, source.token, {
            content,
            allowed_mentions: { parse: [] },
          });
        }
      }
    } catch (error) {
      console.error(formatDiagnostic(diagnostic(error)));
    }
  });
  gateway.on(WebSocketShardEvents.Error, (error) => console.error(formatDiagnostic(diagnostic(error))));
  gateway.on(WebSocketShardEvents.Ready, (data) => console.log(`Connected as ${data.user.username}`));
  const stopped = Promise.withResolvers<void>();
  const shutdown = () => stopped.resolve();
  Deno.addSignalListener("SIGINT", shutdown);
  if (Deno.build.os !== "windows") Deno.addSignalListener("SIGTERM", shutdown);
  try {
    await gateway.connect();
    await stopped.promise;
  } finally {
    Deno.removeSignalListener("SIGINT", shutdown);
    if (Deno.build.os !== "windows") Deno.removeSignalListener("SIGTERM", shutdown);
    await gateway.destroy();
  }
}
