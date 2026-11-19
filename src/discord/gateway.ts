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
import { context, type Source } from "../config.ts";
import { diagnostic, formatDiagnostic, trace } from "../process.ts";
import { Position, Prepared } from "@darkhorseprojects/portable-agents";
import type { Host } from "../host.ts";
import { deriveThreadTitle } from "./format.ts";
import type { registerCommand } from "./commands.ts";
import { DiscordState } from "./state.ts";
import { z } from "zod";

export async function runConnector(
  handle: string,
  credential: DiscordCredential,
  host: Host,
  commands: Awaited<ReturnType<typeof registerCommand>>,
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
    const event = `${command ? "interaction" : "message"}:${source.id}`;
    const started = performance.now();
    if (
      !command && (source.webhook_id || source.author.id === credential.bot ||
        source.author.bot && !source.mentions.some((user) => user.id === credential.bot))
    ) {
      trace("receive-drop", { event, reason: "bot-or-webhook" });
      return "";
    }
    if ((await gateway.fetchStatus()).get(shardId) !== WebSocketShardStatus.Ready) {
      throw new Error("Discord is reconnecting");
    }
    let channel = command ? source.channel?.id : source.channel_id;
    if (!channel) throw new Error("A channel is required");
    const member = command ? (source.member?.user ?? source.user!).id : source.author.id;
    const mention = new RegExp(`<@!?${credential.bot}>`);
    const args: Record<string, string | number | boolean> = command
      ? Object.fromEntries(
        (source.data.options ?? []).flatMap((option) =>
          "value" in option
            ? [[
              source.data.name === "agent" ? commands.paths.get(option.name) ?? option.name : option.name,
              option.value,
            ]]
            : []
        ),
      )
      : {};
    const text = command
      ? typeof args.prompt === "string" ? args.prompt : ""
      : source.content.replace(mention, "").trim();
    const attachments = command
      ? typeof args.image === "string"
        ? [source.data.resolved?.attachments?.[args.image]].filter((image) => image !== undefined)
        : []
      : source.attachments;
    if (!command && !text && !attachments.length) {
      trace("receive-drop", { event, reason: "empty-content", content: source.content.length });
      return "";
    }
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
    trace("receive-input", {
      event,
      dm: !source.guild_id,
      command: command ? source.data.name : null,
      channel,
      member,
      content: command ? text.length : source.content.length,
      text: text.length,
      mentioned: !command && source.mentions.some((user) => user.id === credential.bot),
    });
    let decision;
    try {
      decision = await host.policy.select(input, host.signal);
    } catch (error) {
      const failure = diagnostic(error);
      trace("policy-error", { event, code: failure.code, message: failure.message });
      throw error;
    }
    trace("policy", { event, policy: decision?.policy ?? null, route: decision?.route ?? null });
    if (!decision) return "No policy authorizes this invocation.";
    if (decision.settings.handle !== handle) throw new Error("Route selected another agent's Discord connection");
    if (!state.begin(input.event.id)) return "This event was already handled; it was not repeated.";
    const budget = { messages: 0 };
    try {
      const passive = !command && !input.event.dm && !input.event.mentioned;
      if (!command && !passive && decision.route === "channel" && !input.resource.parent) {
        await host.authorize(decision, input, { kind: "thread", channel }, host.signal);
        const original = await api.channels.getMessage(channel, source.id, { signal: host.signal });
        const parent = channel;
        channel = original.flags && original.flags & MessageFlags.HasThread
          ? original.id
          : (await api.channels.createThread(
            channel,
            { name: deriveThreadTitle(text), auto_archive_duration: 60 },
            source.id,
            { signal: host.signal },
          )).id;
        parents.set(channel, parent);
        input.resource = { ...input.resource, channel, parent, conversation: `${credential.application}:${channel}` };
        const selected = await host.policy.select(input, host.signal);
        if (!selected || selected.policy !== decision.policy || selected.settings.handle !== handle) {
          throw new Error("Thread placement changed the selected policy");
        }
        decision = selected;
      }
      const discovery = await host.describe(decision.settings);
      if (
        command && !["agent", "reset"].includes(source.data.name) &&
        !discovery.commands.some((c) => c.name === source.data.name)
      ) throw new Error("Command is not exposed by this policy");
      const identity = JSON.stringify([handle, decision.policy, member, input.resource.conversation]);
      if (command && source.data.name === "reset") {
        await host.authorize(decision, input, { kind: "configure" }, host.signal);
        state.overlays.delete(identity);
        return "Personal settings reset. History is unchanged.";
      }
      let selected = decision;
      let body = text;
      if (passive && (!discovery.intake || !text)) return "";
      const settingsOnly = command && source.data.name === "agent" && !text && !attachments.length;
      const overlay = { ...state.overlays.get(identity) };
      if (command && source.data.name === "agent") {
        for (const [path, value] of Object.entries(args)) {
          if (!["prompt", "policy", "image"].includes(path)) overlay[path] = value;
        }
      }
      if (Object.keys(overlay).length) {
        const config = structuredClone(z.record(z.string(), z.unknown()).parse(selected.settings.config));
        for (const [path, value] of Object.entries(overlay)) {
          if (!Object.hasOwn(discovery.options, path)) throw new Error(`Setting is not exposed: ${path}`);
          let target = config;
          const names = path.split(".");
          for (const name of names.slice(0, -1)) {
            target[name] = z.record(z.string(), z.unknown()).parse(target[name] ?? {});
            target = target[name] as typeof target;
          }
          target[names.at(-1)!] = z.fromJSONSchema(discovery.options[path])
            .parse(value);
        }
        selected = { ...decision, settings: { ...decision.settings, config } };
      }
      if (discovery.methods.includes("prepare")) {
        const { invocation_ms, web_ms } = selected.settings.limits;
        const signal = AbortSignal.any([host.signal, AbortSignal.timeout(invocation_ms || web_ms)]);
        const at = "timestamp" in source
          ? source.timestamp
          : new Date(Number((BigInt(source.id) >> 22n) + 1420070400000n)).toISOString();
        const images: { type: string; data: string }[] = [];
        if (!passive && attachments.length) {
          await host.authorize(decision, input, { kind: "configure" }, signal);
          if (!discovery.intake) throw new Error("Agent does not accept images");
          let bytes = 0;
          for (const attachment of attachments) {
            const type = attachment.content_type;
            if (!type || !["image/png", "image/jpeg", "image/webp"].includes(type)) {
              throw new Error("Unsupported attachment type");
            }
            if (bytes + attachment.size > discovery.intake.image_bytes) {
              throw new Error("Image input exceeds byte limit");
            }
            const response = await fetch(attachment.url, { redirect: "error", signal });
            if (!response.ok || !response.body) throw new Error(`Discord attachment: HTTP ${response.status}`);
            const chunks: Uint8Array[] = [];
            for await (const chunk of response.body) {
              bytes += chunk.length;
              if (bytes > discovery.intake.image_bytes) throw new Error("Image input exceeds byte limit");
              chunks.push(chunk);
            }
            images.push({ type, data: Buffer.concat(chunks).toString("base64") });
          }
        }
        const prepared = Prepared.parse(
          await host.call(selected, input, "configure", "prepare", [
            selected.settings.config,
            context(input, decision.policy),
            { key: source.id, at, text, images, passive, policy: decision.policy },
          ], signal),
        );
        selected = { ...decision, settings: { ...decision.settings, config: prepared.config } };
        await host.authorize(selected, input, { kind: "configure" }, signal);
        if (passive) {
          if (prepared.history && discovery.intake) {
            await host.call(selected, input, "append", "append", [prepared.config, {
              records: [{ key: source.id, author: input.subject.handle, at, text }],
            }], signal);
          }
          return "";
        }
        body = JSON.stringify(prepared.input);
        if (!settingsOnly && prepared.history && discovery.intake) {
          const upper = BigInt(source.id) - 1n;
          for (;;) {
            const { config, through } = Position.parse(
              await host.call(
                selected,
                input,
                "position",
                "position",
                [selected.settings.config],
                signal,
              ),
            );
            selected.settings.config = config;
            trace("receive-position", { event, through });
            const lower = through === null ? null : BigInt(through);
            if (lower !== null && lower >= upper) break;
            const caught: { key: string; author: string; at: string; text: string }[] = [];
            let scanned = 0;
            if (lower !== null) await host.authorize(selected, input, { kind: "history", channel }, signal);
            for (let before = source.id; lower !== null && BigInt(before) > lower;) {
              trace("receive-history-page", { event, channel, before, scanned });
              const page = await api.channels.getMessages(channel, { before, limit: 100 }, { signal });
              let oldest = BigInt(before);
              for (const message of page) {
                const id = BigInt(message.id);
                if (id < oldest) oldest = id;
                if (id <= lower || id > upper) continue;
                if (++scanned > discovery.intake.max_records) throw new Error("Discord catch-up exceeds record limit");
                if (message.author.id !== credential.bot && message.content) {
                  caught.push({
                    key: message.id,
                    author: `discord:user:${message.author.id}`,
                    at: message.timestamp,
                    text: message.content,
                  });
                }
              }
              if (page.length < 100 || oldest <= lower) break;
              if (oldest >= BigInt(before)) throw new Error("Discord history cursor did not advance");
              before = oldest.toString();
            }
            caught.sort((a, b) => BigInt(a.key) < BigInt(b.key) ? -1 : 1);
            trace("receive-history", { event, scanned, records: caught.length });
            try {
              await host.call(selected, input, "append", "append", [config, {
                records: caught,
                scan: { after: through, through: upper.toString() },
              }], signal);
              break;
            } catch (error) {
              if (diagnostic(error).code !== "HistoryMoved") throw error;
            }
          }
        }
      } else if (attachments.length) throw new Error("Agent does not accept attachments");
      if (settingsOnly) {
        await host.authorize(selected, input, { kind: "configure" }, host.signal);
        state.overlays.set(identity, overlay);
        return "Personal settings updated. No invocation was started.";
      }
      const emit = state.delivery(
        api,
        channel,
        selected.settings.limits,
        (signal) => host.authorize(selected, input, { kind: "output", channel }, signal),
        budget,
      );
      trace("invoke-start", { event });
      const result = await host.invoke(
        selected,
        input,
        new TextEncoder().encode(body),
        emit,
      );
      trace("invoke-end", {
        event,
        ms: Math.round(performance.now() - started),
        result: result === null ? null : typeof result,
      });
      if (result !== null) {
        await emit(
          {
            type: "text/plain",
            data: new TextEncoder().encode(typeof result === "string" ? result : JSON.stringify(result)),
            final: true,
          },
          host.signal,
        );
      }
      return "Completed. Results were posted to the conversation.";
    } catch (error) {
      const failure = diagnostic(error);
      trace("receive-error", {
        event,
        code: failure.code,
        message: failure.message,
        ms: Math.round(performance.now() - started),
      });
      console.error(formatDiagnostic(failure));
      const text = formatDiagnostic(failure);
      if (command) {
        await host.authorize(decision, input, { kind: "output", channel }, host.signal);
        return text;
      }
      const selected = decision;
      try {
        const emit = state.delivery(
          api,
          channel,
          selected.settings.limits,
          (signal) => host.authorize(selected, input, { kind: "output", channel }, signal),
          budget,
        );
        await emit({ type: "text/plain", data: new TextEncoder().encode(text), final: true }, host.signal);
      } catch (deliveryError) {
        console.error(formatDiagnostic(diagnostic(deliveryError)));
      }
      return "";
    } finally {
      state.end(input.event.id);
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
        case GatewayDispatchEvents.MessageCreate: {
          trace("discord-message", {
            id: packet.d.id,
            channel: packet.d.channel_id,
            dm: !packet.d.guild_id,
            author: packet.d.author.id,
            bot: packet.d.author.bot,
            content: packet.d.content.length,
            mentions: packet.d.mentions.length,
          });
          const result = await receive(packet.d, shardId);
          if (typeof result === "string" && result) {
            trace("discord-message-result", { id: packet.d.id, result });
          }
          break;
        }
        case GatewayDispatchEvents.InteractionCreate: {
          const source = packet.d;
          if (
            source.type !== InteractionType.ApplicationCommand ||
            source.data.type !== ApplicationCommandType.ChatInput || !commands.names.has(source.data.name)
          ) break;
          trace("discord-interaction", {
            id: source.id,
            command: source.data.name,
            channel: source.channel?.id ?? null,
            guild: source.guild_id ?? null,
          });
          await api.interactions.defer(source.id, source.token, { flags: MessageFlags.Ephemeral });
          let text: string;
          try {
            text = await receive(source as APIChatInputApplicationCommandInteraction, shardId);
          } catch (error) {
            const failure = diagnostic(error);
            console.error(formatDiagnostic(failure));
            text = "The request could not be completed.";
          }
          await api.interactions.editReply(source.application_id, source.token, {
            content: text.length <= 2000 ? text : "",
            files: text.length > 2000
              ? [{
                name: "diagnostic.txt",
                data: new TextEncoder().encode(text),
                contentType: "text/plain; charset=utf-8",
              }]
              : undefined,
            allowed_mentions: { parse: [] },
          });
        }
      }
    } catch (error) {
      console.error(formatDiagnostic(diagnostic(error)));
    }
  });
  gateway.on(WebSocketShardEvents.Error, (error) => console.error(formatDiagnostic(diagnostic(error))));
  gateway.on(WebSocketShardEvents.Ready, (data) => {
    console.log(`Connected as ${data.user.username}`);
    trace("discord-ready", { user: data.user.username, id: data.user.id, guilds: data.guilds.length });
  });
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
