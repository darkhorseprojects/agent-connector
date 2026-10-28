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
import { type ConnectorConfig, invocationConfig, optionValues, parseConfig } from "./config.ts";
import { join } from "node:path";
import { deriveThreadTitle, splitDiscordMessages } from "./discord/format.ts";
import { route, selectPolicy } from "./route.ts";
import { type Request, Store } from "./store.ts";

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
    const data = new Uint8Array(
      await new Response(response.body.pipeThrough(new ByteSliceStream(0, remaining + 1))).arrayBuffer(),
    );
    if (!data.length || data.length > remaining) throw new Error("invalid image length");
    total += data.length;
    images.push({ type: type!, data: data.toBase64() });
  }
  return images;
}

export async function runConnector({ token, config }: { token: string; config: ConnectorConfig }) {
  const store = new Store(config);
  const rest = new REST({ version: "10" }).setToken(token);
  const api = new API(rest);
  const gateway = new WebSocketManager({
    token,
    rest,
    intents: GatewayIntentBits.Guilds | GatewayIntentBits.GuildMessages | GatewayIntentBits.DirectMessages |
      GatewayIntentBits.MessageContent,
  });
  const parents = new Map<string, string | null>();
  const observations = new Map<string, { abort: boolean; controller: AbortController }>();
  const sessions = new Map<string, Record<string, unknown>>();
  for (const request of store.open()) {
    if (request.persistent && request.detached && !request.abort) store.event(request.id, "observation_resumed");
  }

  const drain = () => {
    let occupied = [...observations.values()].filter((item) => !item.abort && !item.controller.signal.aborted).length;
    for (const admission of store.open()) {
      const { abort, observationKey: key } = admission;
      const previous = observations.get(admission.id)?.controller;
      if (abort && previous && !previous.signal.aborted) {
        previous.abort();
        occupied--;
      }
      if (!admission.ready || observations.has(key) || !abort && occupied >= config.concurrency) continue;
      const controller = new AbortController();
      const observing = AbortSignal.any([
        controller.signal,
        ...(abort || config.limits.observation_ms
          ? [AbortSignal.timeout(abort ? config.limits.stop_ms : config.limits.observation_ms)]
          : []),
      ]);
      if (!abort) {
        occupied++;
        store.event(admission.id, "preparation_started");
      }
      observations.set(key, { abort, controller });
      void execute(admission, config, api, store, sessions, observing, abort).catch(console.error).finally(() => {
        observations.delete(key);
        drain();
      });
    }
  };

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
      if (!source.mentions.some((user) => user.id === config.identity.bot)) return;
      let trusted = false;
      for (const peer of Object.values(config.peers)) {
        if (peer.mention && !peer.temporary && peer.bot === source.author.id) trusted = true;
      }
      if (!trusted) return;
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
    };
    const selected = selectPolicy(config, { ...context, parent });
    context.policy = selected.policy!;
    const policy = config.agents[context.policy];
    const fields = command
      ? (source.data.options ?? []).flatMap((item) => "options" in item ? item.options ?? [] : [item])
      : [];
    const args = Object.fromEntries(fields.flatMap((item) => "value" in item ? [[item.name, item.value]] : []));
    const action = command ? source.data.name : "message";
    const subcommand = command ? source.data.options?.[0]?.name : undefined;
    if (command && source.type === InteractionType.ApplicationCommandAutocomplete) {
      if (!policy || !["agent", "queue"].includes(action)) {
        await api.interactions.createAutocompleteResponse(source.id, source.token, { choices: [] });
        return;
      }
      const key = `catalog:${member}:${context.channel}`;
      const previous = observations.get(key);
      previous?.controller.abort();
      if (
        [...observations.values()].filter((item) => !item.abort && !item.controller.signal.aborted).length >=
          config.concurrency
      ) {
        await api.interactions.createAutocompleteResponse(source.id, source.token, { choices: [] });
        return;
      }
      const controller = new AbortController();
      const observing = AbortSignal.any([controller.signal, AbortSignal.timeout(2000)]);
      observations.set(key, { abort: false, controller });
      try {
        const focused = fields.find((item) => "focused" in item && item.focused);
        const field = focused && policy.parameters[focused.name];
        if (!field?.autocomplete) throw new Error("autocomplete option is not enabled");
        const catalog = z.array(z.object({ ref: z.string(), name: z.string() })).parse(
          await runAgent({
            agent: policy,
            context,
            entry: "models",
            input: JSON.stringify({ role: field.autocomplete }),
            signal: observing,
          }),
        );
        const query = String(args[focused!.name]).toLowerCase();
        const matches = catalog.filter((model) => `${model.ref} ${model.name}`.toLowerCase().includes(query)).slice(
          0,
          25,
        );
        if (matches.some((model) => model.ref.length > 100)) throw new Error("model reference exceeds Discord limit");
        observing.throwIfAborted();
        await api.interactions.createAutocompleteResponse(source.id, source.token, {
          choices: matches.map((model) => ({ name: model.ref, value: model.ref })),
        });
      } catch (error) {
        if (!controller.signal.aborted) {
          console.error(formatDiagnostic(diagnostic(error), source.id, "models.autocomplete"));
          await api.interactions.createAutocompleteResponse(source.id, source.token, { choices: [] });
        }
      } finally {
        if (observations.get(key)?.controller === controller) observations.delete(key);
        drain();
      }
      return;
    }
    const request = command
      ? selected.policy &&
        { input: ["agent", "queue"].includes(action) ? String(args.prompt ?? "").trim() : "", createThread: false }
      : route(config, source, selected, parent);
    if (!request) {
      if (command) throw new Error("This command is not configured here.");
      return;
    }
    if (command && ["views", "render", "world"].includes(action)) {
      const editing = action === "world" && subcommand !== "view";
      const permitted = policy.user?.members.includes(member);
      if (editing ? !permitted : !policy.inspect && !(action === "world" && permitted)) {
        throw new Error(editing ? "World editing is not granted to you here." : "Inspection is not granted here.");
      }
      if (
        [...observations.values()].filter((item) => !item.abort && !item.controller.signal.aborted).length >=
          config.concurrency
      ) {
        throw new Error("All observation slots are occupied; retry shortly.");
      }
      const point = args.point === undefined ? undefined : Id.parse(args.point);
      const controller = new AbortController();
      observations.set(source.id, { abort: false, controller });
      try {
        const value = await runAgent({
          agent: policy,
          context,
          entry: action,
          input: JSON.stringify(action === "world" ? { ...args, action: subcommand } : { event: Id.parse(point) }),
          view: editing ? "user" : "agent",
          signal: AbortSignal.any([
            controller.signal,
            ...(config.limits.observation_ms ? [AbortSignal.timeout(config.limits.observation_ms)] : []),
          ]),
        });
        const result = z.object({
          request: z.object({ method: z.string(), url: z.string(), body: z.string() }).optional(),
          bindings: z.array(z.unknown()).optional(),
          base: z.string().optional(),
          ref: z.string().optional(),
          dirty: z.boolean().optional(),
        }).parse(value);
        const content = action === "world"
          ? `World ${subcommand} · ${result.ref} @ ${result.base?.slice(0, 7)}${
            result.dirty ? " · unsaved changes" : ""
          }`
          : `Prompt #${point} · ${action}`;
        if (editing) return content;
        const text = action === "world"
          ? JSON.stringify(result.bindings ?? [], null, 2)
          : action === "render"
          ? result.request!.body
          : JSON.stringify(value, null, 2);
        const data = new TextEncoder().encode(text);
        if (data.length > config.limits.rpc_bytes) {
          throw new Error("Inspection exceeds rpc_bytes; increase the configured limit.");
        }
        const messages = action === "world" ? splitDiscordMessages(text, 2000 - content.length - 1, "janet") : [];
        await api.interactions.editReply(source.application_id, source.token, {
          content: content + (action === "world" ? `\n${messages.shift()!.content}` : ""),
          files: action === "world" ? [] : [{
            name: `${action}-${point}.json`,
            data,
            contentType: "application/json; charset=utf-8",
          }],
          allowed_mentions: { parse: [] },
        });
        for (const message of messages) {
          await api.interactions.followUp(source.application_id, source.token, {
            ...message,
            flags: MessageFlags.Ephemeral,
            allowed_mentions: { parse: [] },
          });
        }
      } finally {
        observations.delete(source.id);
        drain();
      }
      return;
    }
    const session = JSON.stringify([context.application, context.policy, member, context.channel]);
    if (action === "abort" || action === "queue" && subcommand !== "add") {
      const requests = store.open(context);
      if (subcommand === "list") {
        return requests.length
          ? requests.map((item) => {
            const state = item.abort
              ? item.facts.failure && !observations.has(item.observationKey) ? "paused; retry /abort" : "interrupting"
              : observations.has(item.id)
              ? "active"
              : item.detached
              ? "detached; /queue resume"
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
      if (subcommand === "resume") {
        for (const item of targets) {
          if (!item.persistent || !item.detached || item.abort) {
            throw new Error("Only detached durable requests can reattach.");
          }
          store.event(item.id, "observation_resumed");
        }
        drain();
        return `Reattached ${targets.length} request(s).`;
      }
      for (const item of targets) store.event(item.id, "abort_requested", { member });
      drain();
      return targets.length
        ? "Interruption requested. Performed effects are not rolled back."
        : "Nothing running here.";
    }
    if (action === "reset") {
      sessions.delete(session);
      return "Restored ac.yaml defaults here. History and world files are unchanged.";
    }
    const image = command && typeof args.image === "string"
      ? source.data.resolved?.attachments?.[args.image]
      : undefined;
    if (image && !policy.images) throw new Error("This agent does not accept images.");
    const attachments = command
      ? image ? [image] : []
      : policy.images
      ? source.attachments.filter((item) => item.content_type?.startsWith("image/"))
      : [];
    const values = command && ["agent", "queue"].includes(action)
      ? Object.fromEntries(Object.entries(args).filter(([name]) => !["prompt", "image"].includes(name)))
      : {};
    const preferences = sessions.get(session);
    const overrides = optionValues(policy, { ...preferences, ...values });
    const inputOptions = invocationConfig(policy, {}, overrides, "agent", "input");
    if (action === "agent" && !request.input && !image) {
      for (const name of Object.keys(values)) {
        const field = policy.parameters[name];
        if (field.path[0] !== "config" && field.path.join(".") !== "input.persist") {
          throw new Error(`${name} requires an inquiry.`);
        }
      }
      sessions.set(session, overrides);
      return Object.values(policy.parameters).map((field) =>
        `${field.name}: ${Object.hasOwn(overrides, field.name) ? String(overrides[field.name]) : String(field.default)}`
      ).join("\n") + "\nApplies here · /reset restores defaults.";
    }
    if (action === "queue" && !request.input && !image) throw new Error("Provide a prompt or image to queue.");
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
      if (attachments.length) throw new Error("Direct execution does not accept images.");
    }
    const id = crypto.randomUUID();
    const input = JSON.stringify({
      ...inputOptions,
      ...(view === "user" ? { code } : {
        text: request.input || "Describe each attached image.",
        images: await loadImages(
          attachments,
          AbortSignal.any(config.limits.observation_ms ? [AbortSignal.timeout(config.limits.observation_ms)] : []),
        ),
      }),
      request: id,
      author: member,
      at: new Date(command ? DiscordSnowflake.timestampFrom(source.id) : source.timestamp).toISOString(),
    });
    const admitted = store.admit({
      id,
      deployment: policy.deployment,
      grantExpiresAt: config.limits.grant_lifetime_ms ? Date.now() + config.limits.grant_lifetime_ms : null,
      context,
      input,
      persistent: inputOptions.persist !== false,
      overrides: Object.fromEntries(
        Object.entries(overrides).filter(([name]) => policy.parameters[name].path[0] === "config"),
      ),
      source: {
        command,
        view,
        replace: action !== "queue",
        preferences: request.createThread ? preferences : undefined,
        parent,
        createThread: request.createThread,
      },
    }, `${command ? "interaction" : "message"}:${config.identity.application}:${source.id}`);
    drain();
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
            ["agent", "queue", "reset", "world", "abort", "views", "render"].includes(source.data.name)
          ) {
            await api.interactions.defer(source.id, source.token, { flags: MessageFlags.Ephemeral });
            let content;
            try {
              content = await receive(source as APIChatInputApplicationCommandInteraction, shardId);
            } catch (error) {
              console.error(formatDiagnostic(diagnostic(error), source.id, `command.${source.data.name}`));
              content = String(error).slice(0, 2000);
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
        }).catch(console.error);
      }
    }
  });
  gateway.on(WebSocketShardEvents.Error, console.error);
  gateway.on(WebSocketShardEvents.Ready, (data) => {
    console.log(`Connected as ${data.user.username}`);
    drain();
  });
  gateway.on(WebSocketShardEvents.Resumed, drain);
  await gateway.connect();
}

export async function execute(
  admission: Request,
  config: ConnectorConfig,
  api: API,
  store: Store,
  sessions: Map<string, Record<string, unknown>>,
  signal: AbortSignal,
  abort: boolean,
) {
  let stage = abort ? "request.abort" : "message.prepare";
  const context = { ...admission.context, channel: admission.facts.thread_ready?.channel ?? admission.context.channel };
  const policy = config.agents[admission.context.policy];
  let typing: ReturnType<typeof setInterval> | undefined;
  try {
    signal.throwIfAborted();
    if (abort && !admission.facts.invocation_attempted) {
      store.event(admission.id, "cancelled");
      return;
    }
    if (
      !policy ||
      selectPolicy(config, { ...admission.context, parent: admission.source.parent }).policy !==
        admission.context.policy
    ) {
      throw new Error("Saved request is no longer authorized here.");
    }
    if (policy.deployment !== admission.deployment) {
      throw new Error("Saved deployment changed; inspect the original request.");
    }
    const invocation = { agent: policy, context, override: admission.overrides, view: admission.source.view, signal };
    if (abort) {
      const receipt = z.object({ run: Id, state: z.enum(["cancelled", "completed"]) }).parse(
        await runAgent({
          ...invocation,
          input: JSON.stringify({ request: admission.id, reason: "requested by the caller" }),
          entry: "abort",
        }),
      );
      store.event(admission.id, "cancelled", receipt);
      return;
    }
    if (admission.input === null) throw new Error("Temporary input is unavailable");
    const input = JSON.parse(admission.input);
    if (admission.source.peer) {
      const caller = admission.context.caller;
      const directories = await Promise.all(
        Object.values(config.peers).map(async (peer) => ({ ...peer, directory: await Deno.realPath(peer.directory) })),
      );
      const grant = directories.find((peer) => peer.directory === caller?.agent);
      if (!grant || input.code && !grant.code) throw new Error("target peer authority is not granted");
      const source = admission.source.peer.directory;
      if (source !== caller?.agent) throw new Error("peer caller changed");
      const origin = new Store(parseConfig(await Deno.readTextFile(join(source, "ac.yaml")), source));
      try {
        if (origin.authority(admission.source.peer.scope).request !== caller.request) {
          throw new Error("peer request changed");
        }
      } finally {
        origin.close();
      }
    }
    if (admission.source.view === "user" && !policy.user?.members.includes(context.member)) {
      throw new Error("Saved user authority revoked");
    }
    if (admission.source.createThread && !admission.facts.thread_ready) {
      const source = await api.channels.getMessage(admission.context.channel, admission.context.message);
      if (source.flags && source.flags & MessageFlags.HasThread) {
        const thread = await api.channels.get(source.id);
        if (!("parent_id" in thread) || thread.parent_id !== admission.context.channel) {
          throw new Error("Existing message thread is unavailable.");
        }
        context.channel = thread.id;
      } else {
        if (admission.facts.thread_attempt) throw new Error("AMBIGUOUS thread creation: inspect before retrying.");
        store.event(admission.id, "thread_attempt");
        context.channel = (await api.channels.createThread(
          admission.context.channel,
          {
            name: deriveThreadTitle(input.text ?? input.code),
            auto_archive_duration: 60,
          },
          source.id,
          { reason: "Agent Connector request", signal },
        )).id;
      }
      store.event(admission.id, "thread_ready", { channel: context.channel });
    }
    if (admission.source.createThread) {
      const session = JSON.stringify([context.application, context.policy, context.member, context.channel]);
      if (!sessions.has(session)) sessions.set(session, { ...admission.source.preferences });
    }
    if (admission.persistent && !admission.facts.invocation_attempted) {
      const lane = JSON.stringify([context.policy, context.member, context.channel]);
      const cursor = store.cursor(lane);
      const page = (await api.channels.getMessages(context.channel, {
        limit: Math.min(100, config.limits.pending_requests),
      }, { signal }))
        .sort((a, b) => BigInt(a.id) < BigInt(b.id) ? -1 : 1);
      const known = store.known(page.map((message) => message.id), context);
      const records = page.filter((message) =>
        message.id !== context.message && cursor !== undefined &&
        BigInt(message.id) > BigInt(cursor) && !known.has(message.id) && message.content
      ).map((message) => ({
        key: `message:${context.application}:${message.id}:${
          message.edited_timestamp ? Date.parse(message.edited_timestamp) : 0
        }`,
        author: message.author.id,
        at: new Date(message.edited_timestamp ?? message.timestamp).toISOString(),
        text: message.content,
      }));
      for (const item of store.unattached(admission.id)) {
        records.push({
          key: `request:${item.id}`,
          author: item.context.member,
          at: JSON.parse(item.input).at,
          text: `[Interrupted input; not proof of execution]\n${item.input}`,
        });
      }
      if (records.length) {
        const receipt = z.object({ events: z.array(Id) }).parse(
          await runAgent({
            agent: policy,
            context,
            entry: "record",
            input: JSON.stringify({ records }),
            signal,
          }),
        );
        if (receipt.events.length !== records.length) throw new Error("Invalid context receipt");
      }
      const head = page.at(-1)?.id ?? context.message;
      store.advance(lane, BigInt(head) > BigInt(context.message) ? head : context.message);
    }
    const service = policy.discord || Object.keys(policy.peers).length ? store.grant(admission.id) : undefined;
    stage = "request.ready";
    typing = setInterval(() => {
      if (!signal.aborted) void api.channels.showTyping(context.channel).catch(() => {});
    }, 8000);
    void api.channels.showTyping(context.channel).catch(() => {});
    signal.throwIfAborted();
    if (store.last(admission.id, "abort_requested")) return;
    store.event(admission.id, "invocation_attempted");
    stage = "request.observe";
    const value = await runAgent({
      ...invocation,
      input: admission.facts.invocation_attempted ? JSON.stringify({ request: admission.id }) : admission.input,
      entry: admission.facts.invocation_attempted ? "observe" : admission.source.peer ? "self" : undefined,
      service,
      observe: async (event) => {
        if (event.type === "stderr") {
          const value = { code: "AgentStderr", message: event.text };
          store.event(admission.id, "diagnostic", { code: value.code, level: "info" }, value);
          console.error(formatDiagnostic(value, admission.id));
        } else {
          stage = "message.present";
          await store.present(admission.id, [event.value], context.channel, api, signal);
          stage = "request.observe";
        }
      },
    });
    if (!store.last(admission.id, "application_accepted")) throw new Error("Missing application admission");
    store.event(admission.id, "delivered", { value });
    return value;
  } catch (error) {
    const timeout = signal.aborted && signal.reason?.name === "TimeoutError";
    if (signal.aborted && !timeout || !abort && store.last(admission.id, "abort_requested")) return;
    if (timeout && !abort && admission.persistent) {
      store.event(admission.id, "observation_detached");
      return;
    }
    const branch = store.last<{ branch: number }>(admission.id, "application_accepted")?.branch;
    const failure = diagnostic(error);
    store.event(admission.id, "failure", { stage, branch, code: failure.code }, failure);
    if (!abort && store.last(admission.id, "invocation_attempted")) store.event(admission.id, "abort_requested");
    console.error(
      `${formatDiagnostic(failure, admission.id, stage)}\nInspect with: agc incident ${admission.id} ${
        JSON.stringify(config.directory)
      } --debug`,
    );
    if (abort || !store.last(admission.id, "application_failed")) {
      await api.channels.createMessage(context.channel, {
        content: `${abort ? "Interruption failed; lane paused. Retry /abort." : "Request failed:"} ${
          String(error instanceof Error ? error.message : error).slice(0, 1200)
        }\n-# incident ${admission.id}`,
        allowed_mentions: { parse: [] },
      }, { signal: AbortSignal.timeout(config.limits.stop_ms) }).catch(console.error);
    }
  } finally {
    clearInterval(typing);
  }
}
