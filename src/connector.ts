import { API } from "@discordjs/core/http-only";
import { REST } from "@discordjs/rest";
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
import { diagnostic, formatDiagnostic, runAgent } from "./agent.ts";
import { type ConnectorConfig, invocationConfig, optionValues } from "./config.ts";
import { join } from "node:path";
import { splitDiscordMessages } from "./discord/format.ts";
import { inspections } from "./discord/credentials.ts";
import { route, selectPolicy } from "./route.ts";
import type { Request } from "./store.ts";
import { Runtime } from "./runtime.ts";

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

export async function runConnector({ token, config, commands }: {
  token: string;
  config: ConnectorConfig;
  commands: ReadonlySet<string>;
}) {
  const rest = new REST({ version: "10", retries: 0 }).setToken(token);
  const api = new API(rest);
  await using runtime = new Runtime(config, api);
  const store = runtime.store(config, true);
  const temporary = runtime.store(config, false);
  using lock = await Deno.open(join(config.directory, ".agc", "connector.lock"), {
    create: true,
    write: true,
    mode: 0o600,
  });
  if (!await lock.tryLock(true)) throw new Error("Connector is already running for this instance");
  runtime.run();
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
      messageChannel: command ? undefined : channelId,
      parent,
    };
    const selected = selectPolicy(config, context);
    context.policy = selected.policy!;
    const policy = config.agents[context.policy];
    const fields = command
      ? (source.data.options ?? []).flatMap((item) => "options" in item ? item.options ?? [] : [item])
      : [];
    const args = Object.fromEntries(fields.flatMap((item) => "value" in item ? [[item.name, item.value]] : []));
    const action = command ? source.data.name : "message";
    const subcommand = command ? source.data.options?.[0]?.name : undefined;
    if (command && source.type === InteractionType.ApplicationCommandAutocomplete) {
      using observing = runtime.observe(`catalog:${member}:${context.channel}`, false, 2000);
      let choices: { name: string; value: string }[] = [];
      try {
        if (!policy || !["agent", "queue"].includes(action) || !observing) return;
        const focused = fields.find((item) => "focused" in item && item.focused);
        const field = focused && policy.parameters[focused.name];
        if (!field?.autocomplete) throw new Error("autocomplete option is not enabled");
        const catalog = z.array(z.object({ ref: z.string(), name: z.string() })).parse(
          await runAgent({
            agent: policy,
            context,
            entry: "models",
            input: { role: field.autocomplete },
            signal: observing.signal,
          }).result,
        );
        const query = String(args[focused!.name]).toLowerCase();
        const matches = catalog.filter((model) => `${model.ref} ${model.name}`.toLowerCase().includes(query)).slice(
          0,
          25,
        );
        if (matches.some((model) => model.ref.length > 100)) throw new Error("model reference exceeds Discord limit");
        observing.signal.throwIfAborted();
        choices = matches.map((model) => ({ name: model.ref, value: model.ref }));
      } catch (error) {
        if (Deno.args.includes("--debug") && !observing?.signal.aborted) {
          console.error(formatDiagnostic(diagnostic(error), source.id, "models.autocomplete"));
        }
      } finally {
        if (!observing?.controller.signal.aborted) {
          await api.interactions.createAutocompleteResponse(source.id, source.token, { choices });
        }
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
    if (command && (action === "world" || Object.hasOwn(inspections, action))) {
      const inspection = inspections[action === "world" ? `${action} ${subcommand}` : action];
      if (!inspection) throw new Error("Unknown inspection command.");
      const permitted = policy.user?.members.includes(member);
      const rewind = action === "world" && subcommand === "rewind";
      if (rewind ? !permitted : !policy.inspect && !(inspection.permission === "world" && permitted)) {
        throw new Error("Inspection is not granted here.");
      }
      using observing = runtime.observe(source.id);
      if (!observing) throw new Error("All observation slots are occupied; retry shortly.");
      const point = action === "world" ? args.point : args.point === undefined ? undefined : Id.parse(args.point);
      {
        const value = await runAgent({
          agent: policy,
          context,
          entry: action,
          input: action === "world"
            ? { ...args, action: subcommand }
            : { ...(point === undefined ? {} : { event: point }), ...("mode" in args ? { mode: args.mode } : {}) },
          view: rewind ? "user" : "agent",
          signal: observing.signal,
        }).result;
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
            config.limits.rpc_bytes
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
    if (action === "abort" || action === "queue" && subcommand !== "add") {
      const requests = [store, temporary].flatMap((ledger) =>
        ledger.open(context).map((item) => ({ ...item, ledger }))
      );
      if (subcommand === "list") {
        return requests.length
          ? requests.map((item) => {
            const state = item.abort
              ? item.facts.failure && !runtime.observing(item.ledger, item.id, item.abort)
                ? "paused; retry /abort"
                : "interrupting"
              : runtime.observing(item.ledger, item.id)
              ? "active"
              : item.facts.observation_detached
              ? "reattaching automatically"
              : "queued";
            return `${item.id} · ${state}`;
          }).join("\n").slice(0, 2000)
          : "Queue is empty.";
      }
      const id = action === "queue" ? args.request : undefined;
      const targets = requests.filter((item) =>
        id ? item.id === id : item.source.replace || !!item.facts.preparation_started || !!item.facts.thread_attempt
      );
      if (id && !targets.length) throw new Error("Request is not in your queue.");
      for (const item of targets) item.ledger.event(item.id, "abort_requested", { member });
      runtime.drain();
      return targets.length
        ? "Interruption requested. Performed effects are not rolled back."
        : "Nothing running here.";
    }
    if (action === "reset") {
      runtime.sessions.delete(session);
      return "Restored ac.yaml defaults here. History and world files are unchanged.";
    }
    if (request.attachments.length && !policy.images) throw new Error("This agent does not accept images.");
    const values = command && ["agent", "queue"].includes(action)
      ? Object.fromEntries(Object.entries(args).filter(([name]) => !["prompt", "image"].includes(name)))
      : {};
    const preferences = runtime.sessions.get(session);
    const overrides = optionValues(policy, { ...preferences, ...values });
    const inputOptions = invocationConfig(policy, {}, overrides, "agent", "input");
    if (action === "agent" && !request.input && !request.attachments.length) {
      for (const name of Object.keys(values)) {
        const field = policy.parameters[name];
        if (field.path[0] !== "config" && field.path.join(".") !== "input.persist") {
          throw new Error(`${name} requires an inquiry.`);
        }
      }
      runtime.sessions.set(session, overrides);
      return Object.values(policy.parameters).map((field) =>
        `${field.name}: ${Object.hasOwn(overrides, field.name) ? String(overrides[field.name]) : String(field.default)}`
      ).join("\n") + "\nApplies here · /reset restores defaults.";
    }
    if (action === "queue" && !request.input && !request.attachments.length) {
      throw new Error("Provide a prompt or image to queue.");
    }
    let view: Request["source"]["view"] = "agent";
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
      if (!policy.user?.members.includes(member)) throw new Error("Direct execution is not granted to you here.");
      if (request.attachments.length) throw new Error("Direct execution does not accept images.");
    }
    const ledger = inputOptions.persist === false ? temporary : store;
    const target = view === "user" && ledger.persistent
      ? ledger.open(context).findLast((item) =>
        item.source.view === "agent" && !item.abort && item.facts.application_accepted
      )?.facts.application_accepted
      : undefined;
    const input = {
      ...inputOptions,
      ...(target ? { notify: target.task } : {}),
      ...(view === "user" ? { code } : {
        text: request.input || "Describe each attached image.",
        images: await loadImages(
          request.attachments,
          AbortSignal.any(config.limits.observation_ms ? [AbortSignal.timeout(config.limits.observation_ms)] : []),
        ),
      }),
      at: new Date(request.at).toISOString(),
    };
    const admitted = ledger.admit(
      {
        context,
        input,
        overrides: Object.fromEntries(
          Object.entries(overrides).filter(([name]) => policy.parameters[name].path[0] === "config"),
        ),
        source: {
          view,
          replace: action !== "queue" && view === "agent",
          preferences: request.createThread ? preferences : undefined,
          createThread: request.createThread,
        },
      },
      `${command ? "interaction" : "message"}:${config.identity.application}:${source.id}`,
      ledger === store ? temporary : store,
    );
    runtime.drain();
    if (command) return `${action === "queue" ? "Queued" : "Accepted"} ${admitted}. Results are posted here.`;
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
    runtime.drain();
    runtime.flush();
  });
  gateway.on(WebSocketShardEvents.Resumed, runtime.drain);
  await gateway.connect();
  await new Promise<never>(() => {});
}
