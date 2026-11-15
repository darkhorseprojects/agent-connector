import { WebSocketManager, WebSocketShardEvents, WebSocketShardStatus } from "@discordjs/ws";
import { DiscordSnowflake } from "@sapphire/snowflake";
import {
  type APIApplicationCommandAutocompleteInteraction,
  type APIAttachment,
  type APIChatInputApplicationCommandInteraction,
  ApplicationCommandType,
  ChannelType,
  GatewayDispatchEvents,
  GatewayIntentBits,
  type GatewayMessageCreateDispatchData,
  InteractionType,
  MessageFlags,
} from "discord-api-types/v10";
import { ByteSliceStream } from "@std/streams/byte-slice-stream";
import { z } from "zod";
import { diagnostic, formatDiagnostic } from "../process.ts";
import { type ConnectorConfig, invocationOptions } from "../config.ts";
import { deriveThreadTitle, render } from "./format.ts";
import { route, selectPolicy } from "./routes.ts";
import { Host } from "../host.ts";

async function loadImages(attachments: readonly APIAttachment[], signal: AbortSignal) {
  if (attachments.length > 4) throw new Error("too many image attachments");
  const images: { type: string; data: string }[] = [];
  let total = 0;
  for (const attachment of attachments) {
    const type = attachment.content_type;
    if (!["image/png", "image/jpeg", "image/webp"].includes(type ?? "")) {
      throw new Error("unsupported image attachment");
    }
    const remaining = 4 * 1024 * 1024 - total;
    if (!attachment.size || attachment.size > remaining) throw new Error("images exceed 4 MiB");
    const url = new URL(attachment.url);
    if (url.protocol !== "https:" || url.hostname !== "cdn.discordapp.com") throw new Error("invalid image URL");
    const response = await fetch(url, { redirect: "error", signal });
    if (!response.ok || !response.body) throw new Error(`image download failed: HTTP ${response.status}`);
    const data = await new Response(response.body.pipeThrough(new ByteSliceStream(0, remaining + 1))).bytes();
    if (!data.length || data.length > remaining) throw new Error("invalid image length");
    total += data.length;
    images.push({ type: type!, data: data.toBase64() });
  }
  return images;
}

export async function runConnector({ token, config, commands, host }: {
  token: string;
  config: ConnectorConfig;
  commands: ReadonlySet<string>;
  host: Host;
}) {
  const definition = config.definition;
  const api = await host.api(definition.handle);
  const state = host.state(definition);
  const connectedAt = DiscordSnowflake.generate().toString();
  const gateway = new WebSocketManager({
    token,
    rest: api.rest,
    intents: GatewayIntentBits.Guilds | GatewayIntentBits.GuildMessages | GatewayIntentBits.DirectMessages |
      GatewayIntentBits.MessageContent,
  });
  const parents = new Map<string, string | null>();
  const intake = new Map<string, Promise<void>>();
  const receive = async (
    source:
      | GatewayMessageCreateDispatchData
      | APIChatInputApplicationCommandInteraction
      | APIApplicationCommandAutocompleteInteraction,
    shardId: number,
  ): Promise<string | void> => {
    const command = "token" in source;
    if (
      !command && (source.webhook_id !== undefined || source.author.bot &&
          (source.author.id === config.identity.bot ||
            !source.mentions.some((user) => user.id === config.identity.bot)))
    ) return;
    if ((await gateway.fetchStatus()).get(shardId) !== WebSocketShardStatus.Ready) {
      if (command && source.type === InteractionType.ApplicationCommandAutocomplete) {
        await api.interactions.createAutocompleteResponse(source.id, source.token, { choices: [] });
        return;
      }
      if (command) throw new Error("Discord is reconnecting");
      return;
    }
    const channel = command ? source.channel?.id : source.channel_id;
    if (!channel) throw new Error("A channel is required");
    if (source.guild_id && !parents.has(channel)) {
      const info = await api.channels.get(channel);
      const thread = [ChannelType.AnnouncementThread, ChannelType.PublicThread, ChannelType.PrivateThread].includes(
        info.type,
      );
      parents.set(channel, thread && "parent_id" in info ? info.parent_id! : null);
    }
    const parent = parents.get(channel) ?? undefined;
    const member = command ? (source.member?.user ?? source.user!).id : source.author.id;
    const context = {
      application: config.identity.application,
      policy: "",
      member,
      channel,
      guild: source.guild_id,
      message: source.id,
      parent,
    };
    const selected = selectPolicy(definition, context);
    if (!selected.policy) {
      if (command) throw new Error("This command is not configured here");
      return;
    }
    context.policy = selected.policy;
    const policy = config.profiles[selected.policy];
    const settings = policy.policy.imports.discord;
    if (!settings) return;
    const fields = command
      ? (source.data.options ?? []).flatMap((item) => "options" in item ? item.options ?? [] : [item])
      : [];
    const args = Object.fromEntries(fields.flatMap((item) => "value" in item ? [[item.name, item.value]] : []));
    const action = command ? source.data.name : "message";
    const signal = AbortSignal.any([
      host.signal,
      ...(policy.policy.limits.observation_ms ? [AbortSignal.timeout(policy.policy.limits.observation_ms)] : []),
    ]);
    if (command && source.type === InteractionType.ApplicationCommandAutocomplete) {
      let choices: { name: string; value: string }[] = [];
      try {
        const focused = fields.find((item) => "focused" in item && item.focused);
        const field = focused && policy.parameters[focused.name];
        if (field?.autocomplete) {
          const result = z.object({
            choices: z.array(z.object({ name: z.string().min(1).max(100), value: z.string().min(1).max(100) })),
          }).parse(
            await host.call(policy, "app/command", {
              command: field.autocomplete,
              completion: true,
              arguments: { query: String(args[focused!.name] ?? "") },
            }, { context, signal: AbortSignal.any([signal, AbortSignal.timeout(2000)]) }),
          );
          choices = result.choices.slice(0, 25);
        }
      } finally {
        await api.interactions.createAutocompleteResponse(source.id, source.token, { choices });
      }
      return;
    }
    const image = command && typeof args.image === "string"
      ? source.data.resolved?.attachments?.[args.image]
      : undefined;
    const request = command
      ? {
        input: action === "agent" ? String(args.prompt ?? "").trim() : "",
        attachments: image ? [image] : [],
        at: DiscordSnowflake.timestampFrom(source.id),
        createThread: false,
      }
      : route(config, source, selected, parent);
    if (!request) return;
    if (action === "reset") {
      state.reset(context);
      return "Discarded the RAM overlay. Configured defaults restored; history and running work are unchanged.";
    }
    if (command && action !== "agent") {
      const declaration = policy.commands[action];
      if (!declaration) throw new Error("Application command is not granted here");
      const parameters = Object.fromEntries(
        Object.entries(args).map(([name, value]) => {
          const field = declaration.parameters[name];
          if (!field) throw new Error("Unknown application argument");
          return [name, field.schema.parse(value)];
        }),
      );
      const result = z.strictObject({
        value: z.unknown().optional(),
        state: z.unknown().optional(),
        format: z.enum(["markdown", "quote", "code", "json"]).default("json"),
        language: z.string().regex(/^[a-z0-9_+-]{1,32}$/i).optional(),
        footer: z.string().max(1000).regex(/^[^\r\n]*$/).optional(),
      }).parse(
        await host.call(policy, "app/command", { command: action, arguments: parameters }, {
          context,
          signal,
        }),
      );
      const text = result.format === "json"
        ? JSON.stringify(result.value ?? result.state ?? null)
        : z.string().parse(result.value);
      if (new TextEncoder().encode(text).length > definition.limits.rpc_bytes) {
        throw new Error("Command output exceeds rpc_bytes");
      }
      const messages = render({
        kind: "message",
        stream: "commands",
        cursor: null,
        work: null,
        output: {
          id: source.id,
          type: "response",
          format: result.format,
          text,
          language: result.language,
          footer: result.footer,
        },
      }, policy.policy.limits.rpc_bytes);
      if (!messages.length) return "No output.";
      if (definition.limits.output_messages && messages.length > definition.limits.output_messages) {
        throw new Error("Output message limit exhausted");
      }
      for (const [index, message] of messages.entries()) {
        const body = {
          content: message.content,
          files: message.file
            ? [{ name: message.file.name, data: new TextEncoder().encode(message.file.text) }]
            : undefined,
          allowed_mentions: { parse: [] },
        };
        if (index === 0) {
          await api.interactions.editReply(source.application_id, source.token, body);
        } else {
          await api.interactions.followUp(source.application_id, source.token, {
            ...body,
            flags: MessageFlags.Ephemeral,
          });
        }
      }
      return;
    }
    const values = command
      ? Object.fromEntries(Object.entries(args).filter(([name]) => !["prompt", "image"].includes(name)))
      : {};
    const selection = state.session(context);
    const overrides = invocationOptions(policy, { ...selection.options, ...values });
    if (command && !request.input) {
      if (request.attachments.length) throw new Error("Supply a prompt with an image");
      selection.options = overrides;
      selection.ticket = undefined;
      return Object.values(policy.parameters).map((field) =>
        `${field.name}: ${String(overrides[field.name] ?? field.default)}`
      ).join("\n");
    }
    if (request.attachments.length && !settings.images) throw new Error("Images are not enabled");
    let code: string | undefined;
    const opening = /^(`{3,})(?:janet|clojure)[ \t]*(?:\r?\n|$)/.exec(request.input);
    if (opening) {
      const body = request.input.slice(opening[0].length);
      const closing = new RegExp("^[ \\t]*`{" + opening[1].length + ",}[ \\t]*(?:\\r?\\n|$)", "m").exec(body);
      if (!closing) throw new Error("Close the standalone Janet block");
      if (!body.slice(closing.index + closing[0].length).trim()) code = body.slice(0, closing.index);
    }
    if (code !== undefined && (!policy.inputs.includes("code") || request.attachments.length || !code.trim())) {
      throw new Error("Direct execution is not granted or input is invalid");
    }
    const requestId = `${command ? "interaction" : "message"}:${context.application}:${source.id}`;
    const input = {
      ...(code === undefined
        ? {
          text: request.input || "Describe each attached image.",
          images: await loadImages(request.attachments, signal),
        }
        : { code }),
      at: new Date(request.at).toISOString(),
    };
    if (request.createThread) {
      const original = await api.channels.getMessage(context.channel, context.message);
      context.channel = original.flags && original.flags & MessageFlags.HasThread
        ? original.id
        : state.thread(requestId) ??
          (await api.channels.createThread(
            context.channel,
            { name: deriveThreadTitle(request.input), auto_archive_duration: 60 },
            context.message,
            { signal },
          )).id;
      state.thread(requestId, context.channel);
      context.parent = original.channel_id;
    }
    const key = JSON.stringify([context.policy, member, context.channel]);
    const previous = intake.get(key) ?? Promise.resolve();
    let release!: () => void;
    const done = new Promise<void>((resolve) => release = resolve);
    intake.set(key, done);
    await previous;
    try {
      const lower = state.cursor(key);
      let cursor = lower && BigInt(lower) > BigInt(connectedAt) ? lower : connectedAt;
      const upper = (await api.channels.getMessages(context.channel, { limit: 1 }, { signal }))[0]?.id;
      const records = [];
      let scanned = 0;
      while (upper && BigInt(cursor) < BigInt(upper)) {
        const page = (await api.channels.getMessages(context.channel, { after: cursor, limit: 100 }, { signal }))
          .filter((message) => BigInt(message.id) <= BigInt(upper)).sort((a, b) =>
            BigInt(a.id) < BigInt(b.id) ? -1 : 1
          );
        if (!page.length) break;
        scanned += page.length;
        if (scanned > policy.history) throw new Error("Catch-up exceeds the application's history limit");
        for (const message of page) {
          if (
            message.id === context.message || message.author.id === config.identity.bot ||
            !message.content
          ) continue;
          records.push({
            key: `message:${context.application}:${message.id}:${message.edited_timestamp ?? "original"}`,
            author: message.author.id,
            at: message.edited_timestamp ?? message.timestamp,
            text: message.content,
          });
        }
        cursor = page.at(-1)!.id;
      }
      const admitted = await host.call(policy, "app/submit", { request: requestId, input: { ...input, records } }, {
        context,
        override: overrides,
        signal,
      });
      if (upper) state.advance(key, upper);
      if (command) return `Accepted ${JSON.stringify(admitted)}. Results are posted here.`.slice(0, 2000);
    } finally {
      release();
      if (intake.get(key) === done) intake.delete(key);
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
          if (source.type === InteractionType.ApplicationCommandAutocomplete) await receive(source, shardId);
          else if (
            source.type === InteractionType.ApplicationCommand &&
            source.data.type === ApplicationCommandType.ChatInput && commands.has(source.data.name)
          ) {
            await api.interactions.defer(source.id, source.token, { flags: MessageFlags.Ephemeral });
            let content;
            try {
              content = await receive(source as APIChatInputApplicationCommandInteraction, shardId);
            } catch (error) {
              content = formatDiagnostic(diagnostic(error)).slice(0, 1900);
            }
            if (content) {
              await api.interactions.editReply(source.application_id, source.token, {
                content,
                allowed_mentions: { parse: [] },
              });
            }
          }
        }
      }
    } catch (error) {
      console.error(formatDiagnostic(diagnostic(error)));
      if (packet.t === GatewayDispatchEvents.MessageCreate) {
        await api.channels.createMessage(packet.d.channel_id, {
          content: `Request rejected: ${String(error).slice(0, 1600)}`,
          allowed_mentions: { parse: [] },
        }).catch(console.error);
      }
    }
  });
  gateway.on(WebSocketShardEvents.Error, (error) => console.error(formatDiagnostic(diagnostic(error))));
  gateway.on(WebSocketShardEvents.Ready, (data) => {
    console.log(`Connected as ${data.user.username}`);
    void host.observe(definition).catch((error) => console.error(formatDiagnostic(diagnostic(error))));
    void host.flush(definition).catch((error) => console.error(formatDiagnostic(diagnostic(error))));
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
