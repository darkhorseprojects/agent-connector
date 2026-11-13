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
import { diagnostic, formatDiagnostic, Handle } from "../runtime/agent.ts";
import { type ConnectorConfig, invocationConfig } from "../config.ts";
import { join } from "node:path";
import { deriveThreadTitle, splitDiscordMessages } from "./format.ts";
import { inspections } from "./commands.ts";
import { route, selectPolicy } from "./routes.ts";
import { Imports } from "../runtime/host.ts";

const Id = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);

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
    if (url.protocol !== "https:" || url.hostname !== "cdn.discordapp.com") {
      throw new Error("invalid image attachment URL");
    }
    const response = await fetch(url, { redirect: "error", signal });
    if (!response.ok || !response.body) throw new Error(`image download failed: HTTP ${response.status}`);
    const data = await new Response(response.body.pipeThrough(new ByteSliceStream(0, remaining + 1))).bytes();
    if (!data.length || data.length > remaining) throw new Error("invalid image length");
    total += data.length;
    images.push({ type: type!, data: data.toBase64() });
  }
  return images;
}

export async function runConnector({ token, config, commands, imports }: {
  token: string;
  config: ConnectorConfig;
  commands: ReadonlySet<string>;
  imports: Imports;
}) {
  const definition = config.definition;
  const settings = definition.imports.discord!;
  const api = await imports.api(definition.handle);
  const rest = api.rest;
  const state = imports.state(definition);
  await Deno.mkdir(join(definition.instance, ".agc"), { recursive: true, mode: 0o700 });
  using lock = await Deno.open(join(definition.instance, ".agc", "connector.lock"), {
    create: true,
    write: true,
    mode: 0o600,
  });
  if (!await lock.tryLock(true)) throw new Error("Connector is already running for this instance");
  const connectedAt = DiscordSnowflake.generate().toString();
  const gateway = new WebSocketManager({
    token,
    rest,
    intents: GatewayIntentBits.Guilds | GatewayIntentBits.GuildMessages | GatewayIntentBits.DirectMessages |
      GatewayIntentBits.MessageContent,
  });
  const parents = new Map<string, string | null>();

  const receive = async (
    source:
      | GatewayMessageCreateDispatchData
      | APIChatInputApplicationCommandInteraction
      | APIApplicationCommandAutocompleteInteraction,
    shardId: number,
  ): Promise<string | void> => {
    const command = "token" in source;
    if (!command && source.webhook_id !== undefined) return;
    if (!command && source.author.bot) {
      if (source.author.id === config.identity.bot) return;
      if (!source.mentions.some((user) => user.id === config.identity.bot)) return;
    }
    if ((await gateway.fetchStatus()).get(shardId) !== WebSocketShardStatus.Ready) {
      if (!command) return;
      if (source.type !== InteractionType.ApplicationCommandAutocomplete) {
        throw new Error("Discord is reconnecting. Please retry.");
      }
      await api.interactions.createAutocompleteResponse(source.id, source.token, { choices: [] });
      return;
    }
    const channelId = command ? source.channel?.id : source.channel_id;
    if (!channelId) throw new Error("This command requires a channel.");
    if (source.guild_id && !parents.has(channelId)) {
      const channel = await api.channels.get(channelId);
      const thread = channel.type === ChannelType.AnnouncementThread || channel.type === ChannelType.PublicThread ||
        channel.type === ChannelType.PrivateThread;
      if (thread && !channel.parent_id) throw new Error("Thread parent is unavailable.");
      parents.set(channelId, thread ? channel.parent_id! : null);
    }
    const parent = parents.get(channelId) ?? undefined;
    const member = command ? (source.member?.user ?? source.user!).id : source.author.id;
    const context = {
      member,
      channel: channelId,
      guild: source.guild_id,
      application: config.identity.application,
      policy: "",
      message: source.id,
      parent,
    };
    const selected = selectPolicy(definition, context);
    context.policy = selected.policy!;
    const policy = config.profiles[context.policy];
    const fields = command
      ? (source.data.options ?? []).flatMap((item) => "options" in item ? item.options ?? [] : [item])
      : [];
    const args = Object.fromEntries(fields.flatMap((item) => "value" in item ? [[item.name, item.value]] : []));
    const action = command ? source.data.name : "message";
    const subcommand = command ? source.data.options?.[0]?.name : undefined;
    if (command && source.type === InteractionType.ApplicationCommandAutocomplete) {
      const signal = AbortSignal.any([imports.signal, AbortSignal.timeout(2000)]);
      let choices: { name: string; value: string }[] = [];
      try {
        if (!policy || !["agent", "queue"].includes(action)) return;
        const focused = fields.find((item) => "focused" in item && item.focused);
        const field = focused && policy.parameters[focused.name];
        if (!field?.autocomplete) throw new Error("autocomplete option is not enabled");
        const catalog = z.array(z.object({ ref: z.string(), name: z.string() })).parse(
          await imports.call(policy, "models", { role: field.autocomplete }, { context, signal }),
        );
        const query = String(args[focused!.name]).toLowerCase();
        const matches = catalog.filter((model) => `${model.ref} ${model.name}`.toLowerCase().includes(query)).slice(
          0,
          25,
        );
        if (matches.some((model) => model.ref.length > 100)) throw new Error("model reference exceeds Discord limit");
        signal.throwIfAborted();
        choices = matches.map((model) => ({ name: model.ref, value: model.ref }));
      } catch (error) {
        if (Deno.args.includes("--debug") && !signal.aborted) {
          console.error(formatDiagnostic(diagnostic(error), source.id, "models.autocomplete"));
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
      ? selected.policy && {
        input: ["agent", "queue"].includes(action) ? String(args.prompt ?? "").trim() : "",
        attachments: image ? [image] : [],
        at: DiscordSnowflake.timestampFrom(source.id),
        createThread: false,
      }
      : route(config, source, selected, parent);
    if (!request) {
      if (command) throw new Error("This command is not configured here.");
      return;
    }
    if (command && (["world", "memory"].includes(action) || Object.hasOwn(inspections, action))) {
      const inspection = inspections[["world", "memory"].includes(action) ? `${action} ${subcommand}` : action];
      if (!inspection) throw new Error("Unknown inspection command.");
      const permitted = selected.execute !== undefined;
      const rewind = action === "world" && subcommand === "rewind";
      if (rewind ? !permitted : !settings.inspect && !(action === "world" && permitted)) {
        throw new Error("Inspection is not granted here.");
      }
      const signal = AbortSignal.any([
        imports.signal,
        ...(definition.limits.observation_ms ? [AbortSignal.timeout(definition.limits.observation_ms)] : []),
      ]);
      if (action === "memory") {
        const result = await imports.call(policy, `memory/${subcommand}`, args, { context, signal }) as Record<
          string,
          unknown
        >;
        const data = new TextEncoder().encode(JSON.stringify(result, null, 2));
        await api.interactions.editReply(source.application_id, source.token, {
          content: subcommand === "expand" ? "Original source records." : JSON.stringify(result),
          files: subcommand === "expand"
            ? [{ name: "source.json", data, contentType: "application/json; charset=utf-8" }]
            : [],
          allowed_mentions: { parse: [] },
        });
        return;
      }
      const point = action === "world" ? args.point : args.point === undefined ? undefined : Id.parse(args.point);
      {
        const value = await imports.call(
          policy,
          action,
          action === "world"
            ? { ...args, action: subcommand }
            : { ...(point === undefined ? {} : { event: point }), ...("mode" in args ? { mode: args.mode } : {}) },
          { context, view: rewind ? "user" : "agent", signal },
        );
        const { text, summary, ...result } = z.object({
          text: z.string(),
          summary: z.string(),
          request: z.object({ body: z.string() }).optional(),
        }).passthrough().parse(value);
        const data = new TextEncoder().encode(text);
        const files = action === "world" ? [] : [{
          name: `${action}-${Id.parse(result.event)}.md`,
          data,
          contentType: "text/markdown; charset=utf-8",
        }, {
          name: `${action}-${Id.parse(result.event)}.json`,
          data: new TextEncoder().encode(
            action === "render" ? result.request!.body : JSON.stringify(result, null, 2),
          ),
          contentType: "application/json; charset=utf-8",
        }];
        if (
          (action === "world" ? data.length : files.reduce((size, file) => size + file.data.length, 0)) >
            definition.limits.rpc_bytes
        ) {
          throw new Error("Inspection exceeds rpc_bytes; increase the configured limit.");
        }
        const messages = action === "world" ? splitDiscordMessages(text, 2000 - summary.length - 1, "clojure") : [];
        await api.interactions.editReply(source.application_id, source.token, {
          content: summary + (action === "world" ? `\n${messages.shift()!.content}` : ""),
          files,
          allowed_mentions: { parse: [] },
        });
        for (const message of messages) {
          await api.interactions.followUp(source.application_id, source.token, {
            ...message,
            flags: MessageFlags.Ephemeral,
            allowed_mentions: { parse: [] },
          });
        }
      }
      return;
    }
    const session = JSON.stringify([context.application, context.policy, member, context.channel]);
    const lane = JSON.stringify([context.policy, member, context.channel]);
    if (action === "head") {
      const persistent = invocationConfig(policy, {}, imports.sessions.get(session), "input").persist !== false;
      let head = state.head(context, persistent);
      if (args.point !== undefined || args["memory-range"] !== undefined) {
        const point = args.point === undefined ? head?.point : args.point === 0 ? 0 : Id.parse(args.point);
        if (point === undefined) throw new Error("Select a point before setting a memory range.");
        let memory_range: { start: number; end: number } | undefined;
        if (args["memory-range"] !== undefined) {
          const range = /^(\d+):(\d+)$/.exec(String(args["memory-range"]).trim());
          if (!range) throw new Error("Memory range must be start:end, for example 20:100.");
          const start = Number(range[1]);
          const end = Number(range[2]);
          if (
            !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end || end > point ||
            (start === 0) !== (end === 0)
          ) throw new Error("Memory range must be inclusive and within the head; empty history is 0:0.");
          memory_range = { start, end };
        }
        head = state.head(context, persistent, { point, memory_range, store: head?.store });
      }
      if (head?.point === undefined) return "Head automatic · memory all";
      return `Head #${head.point} · memory [${head.memory_range?.start ?? (head.point === 0 ? 0 : 1)},${
        head.memory_range?.end ?? head.point
      }]`;
    }
    if (action === "abort" || action === "queue" && subcommand !== "add") {
      const requests = z.array(Handle.extend({ state: z.string(), replace: z.boolean().optional() })).parse(
        await imports.call(policy, "work", { lane }, { context }),
      );
      if (subcommand === "list") {
        return requests.length
          ? requests.map((item) => `${item.request} · ${item.state}`).join("\n").slice(0, 2000)
          : "Queue is empty.";
      }
      const id = action === "queue" ? args.request : undefined;
      const targets = requests.filter((item) => id ? item.request === id : item.replace || item.state === "active");
      if (id && !targets.length) throw new Error("Request is not in your queue.");
      for (const item of targets) await imports.call(policy, "cancel", Handle.parse(item), { context });
      return targets.length
        ? "Interruption requested. Performed effects are not rolled back."
        : "Nothing running here.";
    }
    if (action === "reset") {
      imports.sessions.delete(session);
      return "Restored ac.yaml defaults here. History and world files are unchanged.";
    }
    if (request.attachments.length && !settings.images) throw new Error("This agent does not accept images.");
    const values = command && ["agent", "queue"].includes(action)
      ? Object.fromEntries(Object.entries(args).filter(([name]) => !["prompt", "image"].includes(name)))
      : {};
    const preferences = imports.sessions.get(session);
    const overrides = { ...preferences, ...values };
    const inputOptions = invocationConfig(policy, {}, overrides, "input");
    if (action === "agent" && !request.input && !request.attachments.length) {
      for (const name of Object.keys(values)) {
        const field = policy.parameters[name];
        if (field.path[0] !== "config" && field.path.join(".") !== "input.persist") {
          throw new Error(`${name} requires an inquiry.`);
        }
      }
      imports.sessions.set(session, overrides);
      return Object.values(policy.parameters).map((field) =>
        `${field.name}: ${Object.hasOwn(overrides, field.name) ? String(overrides[field.name]) : String(field.default)}`
      ).join("\n") + "\nApplies here · /reset restores defaults.";
    }
    if (action === "queue" && !request.input && !request.attachments.length) {
      throw new Error("Provide a prompt or image to queue.");
    }
    let view: "agent" | "user" = "agent";
    let code: string | undefined;
    const opening = /^(`{3,})janet[ \t]*(?:\r?\n|$)/.exec(request.input);
    if (opening) {
      const body = request.input.slice(opening[0].length);
      const closing = new RegExp("^[ \\t]*`{" + opening[1].length + ",}[ \\t]*(?:\\r?\\n|$)", "m").exec(body);
      if (!closing) throw new Error("Close the standalone Janet block before sending it.");
      if (!body.slice(closing.index + closing[0].length).trim()) {
        code = body.slice(0, closing.index);
        if (!code.trim()) throw new Error("The Janet block is empty.");
        view = "user";
      }
    }
    if (view === "user") {
      if (!selected.execute) throw new Error("Direct execution is not granted to you here.");
      if (request.attachments.length) throw new Error("Direct execution does not accept images.");
    }
    const persistent = inputOptions.persist !== false;
    const head = state.head(context, persistent);
    const input: Record<string, unknown> = {
      parent: head?.point,
      memory_range: head?.memory_range,
      store: head?.store,
      ...inputOptions,
      ...(view === "user" ? { code } : {
        text: request.input || "Describe each attached image.",
        images: await loadImages(
          request.attachments,
          AbortSignal.any([
            imports.signal,
            ...(definition.limits.observation_ms ? [AbortSignal.timeout(definition.limits.observation_ms)] : []),
          ]),
        ),
      }),
      at: new Date(request.at).toISOString(),
    };
    const requestId = `${command ? "interaction" : "message"}:${config.identity.application}:${source.id}:0`;
    try {
      if (request.createThread) {
        const original = await api.channels.getMessage(context.channel, context.message);
        if (original.flags && original.flags & MessageFlags.HasThread) context.channel = original.id;
        else {
          const known = state.thread(requestId, persistent);
          context.channel = known ?? (await api.channels.createThread(
            context.channel,
            {
              name: deriveThreadTitle(request.input),
              auto_archive_duration: 60,
            },
            context.message,
            { signal: imports.signal },
          )).id;
        }
        state.thread(requestId, persistent, context.channel);
        context.parent = original.channel_id;
        imports.sessions.set(JSON.stringify([context.application, context.policy, member, context.channel]), overrides);
        if (head) state.head(context, persistent, head);
      }
      input.session = JSON.stringify([context.application, context.policy, member, context.channel]);
      const position = JSON.stringify([context.policy, member, context.channel]);
      const lower = state.cursor(position, persistent);
      const after = lower && BigInt(lower) > BigInt(connectedAt) ? lower : connectedAt;
      const upper = (await api.channels.getMessages(context.channel, { limit: 1 }, { signal: imports.signal }))[0]?.id;
      const records = [];
      let cursor = after;
      let scanned = 0;
      if (upper) {
        while (BigInt(cursor) < BigInt(upper)) {
          const page =
            (await api.channels.getMessages(context.channel, { after: cursor, limit: 100 }, { signal: imports.signal }))
              .filter((message) => BigInt(message.id) <= BigInt(upper)).sort((a, b) =>
                BigInt(a.id) < BigInt(b.id) ? -1 : 1
              );
          if (!page.length) break;
          scanned += page.length;
          if (scanned > policy.history) throw new Error("Catch-up exceeds history-records; position was not advanced");
          const known = state.provenance(page.map((message) => message.id));
          for (const message of page) {
            if (
              message.id === context.message || message.author.id === config.identity.bot || known.has(message.id) ||
              !message.content
            ) continue;
            records.push({
              key: `message:${context.application}:${message.id}:${
                message.edited_timestamp ? Date.parse(message.edited_timestamp) : 0
              }`,
              author: message.author.id,
              at: new Date(message.edited_timestamp ?? message.timestamp).toISOString(),
              text: message.content,
            });
          }
          cursor = page.at(-1)!.id;
        }
      }
      if (JSON.stringify(state.head(context, persistent)) === JSON.stringify(head)) {
        state.head(context, persistent, { ...head, request: requestId });
      }
      const admitted = Handle.parse(
        await imports.call(policy, action === "queue" ? "queue" : "self", {
          ...input,
          records,
          request: requestId,
          lane: JSON.stringify([context.policy, member, context.channel]),
          replace: action !== "queue" && view === "agent",
        }, { context, override: overrides, view }),
      );
      const selectedHead = state.head(context, persistent);
      if (selectedHead?.request === requestId) {
        state.head(context, persistent, {
          ...selectedHead,
          point: Math.max(selectedHead.point ?? 0, admitted.script),
          store: admitted.store,
        });
      }
      if (upper) state.advance(position, upper, persistent);
      if (command) return `${action === "queue" ? "Queued" : "Accepted"} ${admitted.request}. Results are posted here.`;
    } catch (error) {
      state.record(requestId, error, persistent);
      throw error;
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
          else parents.delete(packet.d.id);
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
            source.data.type === ApplicationCommandType.ChatInput &&
            commands.has(source.data.name)
          ) {
            await api.interactions.defer(source.id, source.token, { flags: MessageFlags.Ephemeral });
            let content;
            try {
              content = await receive(source as APIChatInputApplicationCommandInteraction, shardId);
            } catch (error) {
              console.error(formatDiagnostic(diagnostic(error), source.id, `command.${source.data.name}`));
              content = formatDiagnostic(diagnostic(error)).slice(0, 2000);
            }
            if (content) await api.interactions.editReply(source.application_id, source.token, { content });
          }
        }
      }
    } catch (error) {
      console.error(formatDiagnostic(diagnostic(error)));
      if (packet.t === GatewayDispatchEvents.MessageCreate) {
        await api.channels.createMessage(packet.d.channel_id, {
          content: `Request rejected: ${String(error).slice(0, 1600)}`,
          allowed_mentions: { parse: [] },
        }).catch((error) => console.error(formatDiagnostic(diagnostic(error))));
      }
    }
  });
  gateway.on(WebSocketShardEvents.Error, (error) => console.error(formatDiagnostic(diagnostic(error))));
  gateway.on(WebSocketShardEvents.Ready, (data) => {
    console.log(`Connected as ${data.user.username}`);
    void imports.call(config.profiles[definition.profile], "resume").catch((error) =>
      console.error(formatDiagnostic(diagnostic(error)))
    );
    void imports.flush(definition).catch((error) => console.error(formatDiagnostic(diagnostic(error))));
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
