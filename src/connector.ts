import { API } from "@discordjs/core/http-only";
import { AgentError } from "@darkhorseprojects/portable-agents";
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
import { runAgent } from "./agent.ts";
import { type ConnectorConfig, invocationConfig, optionValues } from "./config.ts";
import { deriveThreadTitle } from "./discord/format.ts";
import { render } from "./discord/renderer.ts";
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
  const observations = new Map<
    string,
    { kind: "request" | "abort" | "catalog" | "inspect"; controller: AbortController }
  >();
  const sessions = new Map<string, Record<string, unknown>>();

  const drain = () => {
    let occupied =
      [...observations.values()].filter((item) => item.kind !== "abort" && !item.controller.signal.aborted).length;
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
        AbortSignal.timeout(abort ? config.limits.stop_ms : config.limits.lifetime_ms),
      ]);
      if (!abort) {
        occupied++;
        store.event(admission.id, "preparation_started");
      }
      observations.set(key, { kind: abort ? "abort" : "request", controller });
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
    if (!command && (source.author.bot || source.webhook_id !== undefined)) return;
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
    if (command && source.type === InteractionType.ApplicationCommandAutocomplete) {
      if (!policy || !["agent", "queue"].includes(action)) {
        await api.interactions.createAutocompleteResponse(source.id, source.token, { choices: [] });
        return;
      }
      const key = `catalog:${member}:${context.channel}`;
      const previous = observations.get(key);
      previous?.controller.abort();
      if (
        !previous &&
        [...observations.values()].filter((item) => item.kind !== "abort" && !item.controller.signal.aborted).length >=
          config.concurrency
      ) {
        await api.interactions.createAutocompleteResponse(source.id, source.token, { choices: [] });
        return;
      }
      const controller = new AbortController();
      const observing = AbortSignal.any([controller.signal, AbortSignal.timeout(2000)]);
      const service = store.grant({ context: { ...context, parent }, deployment: policy.deployment });
      observations.set(key, { kind: "catalog", controller });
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
            service,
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
          console.error(`Autocomplete failed: ${error}`);
          await api.interactions.createAutocompleteResponse(source.id, source.token, { choices: [] });
        }
      } finally {
        store.revoke(service.scope);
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
    if (command && ["views", "render"].includes(action)) {
      if (!policy.inspect) throw new Error("Prompt inspection is not granted here.");
      if ([...observations.values()].filter((item) => item.kind !== "abort").length >= config.concurrency) {
        throw new Error("All observation slots are occupied; retry shortly.");
      }
      const point = Id.parse(args.point);
      const controller = new AbortController();
      observations.set(source.id, { kind: "inspect", controller });
      try {
        const value = await runAgent({
          agent: policy,
          context,
          entry: action,
          input: JSON.stringify({ event: point }),
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(config.limits.lifetime_ms)]),
        });
        const result = z.object({
          event: Id,
          request: z.object({ body: z.string() }).optional(),
          views: z.unknown().optional(),
        }).parse(value);
        const text = action === "render" ? result.request!.body : JSON.stringify(value, null, 2);
        const data = new TextEncoder().encode(text);
        if (data.length > config.limits.rpc_bytes) {
          throw new Error("Inspection exceeds rpc_bytes; increase the configured limit.");
        }
        await api.interactions.editReply(source.application_id, source.token, {
          content: `${action === "render" ? "Exact model request" : "Recorded memory windows"} · prompt #${point}`,
          files: [{ name: `${action}-${point}.json`, data, contentType: "application/json; charset=utf-8" }],
          allowed_mentions: { parse: [] },
        });
      } finally {
        observations.delete(source.id);
        drain();
      }
      return;
    }
    const session = JSON.stringify([context.application, context.policy, member, context.channel]);
    const subcommand = command && action === "queue" ? source.data.options?.[0]?.name : undefined;
    if (action === "abort" || action === "queue" && subcommand !== "add") {
      const requests = store.open(context);
      if (subcommand === "list") {
        return requests.length
          ? requests.map((item) => {
            const state = item.abort
              ? "interrupting"
              : observations.has(item.id)
              ? "active"
              : item.facts.detached
              ? "detached"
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
    if (action === "save") {
      if (!Number.isSafeInteger(args.call) || Number(args.call) < 1) {
        throw new Error("Choose the call whose world you want to save.");
      }
      view = "user";
      const settings = Object.entries(args).filter(([name]) => ["call", "branch", "merge", "push"].includes(name))
        .map(([name, value]) => `:${name} ${JSON.stringify(value)}`);
      const message = z.string().trim().min(1).max(2048).parse(args.message);
      code = `(save ${JSON.stringify(message)} {${settings.join(" ")}})`;
    }
    if (view === "user") {
      if (!policy.user?.members.includes(member)) throw new Error("Direct execution is not granted to you here.");
      if (attachments.length) throw new Error("Direct execution does not accept images.");
    }
    const id = crypto.randomUUID();
    const input = JSON.stringify({
      ...inputOptions,
      ...(view === "user" ? { code } : {
        text: request.input || "Describe the attached image.",
        images: await loadImages(attachments, AbortSignal.timeout(config.limits.lifetime_ms)),
      }),
      request: id,
      author: member,
      at: new Date(command ? DiscordSnowflake.timestampFrom(source.id) : source.timestamp).toISOString(),
    });
    const admitted = store.admit({
      id,
      deployment: policy.deployment,
      grantExpiresAt: Date.now() + config.limits.grant_lifetime_ms,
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
            ["agent", "queue", "reset", "save", "abort", "views", "render"].includes(source.data.name)
          ) {
            await api.interactions.defer(source.id, source.token, { flags: MessageFlags.Ephemeral });
            let content;
            try {
              content = await receive(source as APIChatInputApplicationCommandInteraction, shardId);
            } catch (error) {
              content = String(error).slice(0, 2000);
            }
            if (content) await api.interactions.editReply(source.application_id, source.token, { content });
          }
        }
      }
    } catch (error) {
      console.error(error);
    }
  });
  gateway.on(WebSocketShardEvents.Error, console.error);
  gateway.on(WebSocketShardEvents.Ready, (data) => {
    console.log(`Connected as ${data.user.username}`);
    drain();
  });
  gateway.on(WebSocketShardEvents.Resumed, drain);
  setInterval(drain, 30000);
  await gateway.connect();
}

async function execute(
  admission: Request,
  config: ConnectorConfig,
  api: API,
  store: Store,
  sessions: Map<string, Record<string, unknown>>,
  signal: AbortSignal,
  abort: boolean,
) {
  let stage = abort ? "request.abort" : "message.prepare";
  let branch: number | undefined;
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
    if (!admission.persistent && admission.facts.invocation_attempted) {
      const rows = z.array(z.object({ request: z.string(), run: Id, state: z.string() })).parse(
        await runAgent({ ...invocation, input: JSON.stringify({ request: admission.id }), entry: "pending" }),
      );
      const row = rows.find((item) => item.request === admission.id);
      if (!row) throw new Error("Temporary acceptance is uncertain; inspect before replacement");
      if (row.state === "cancelled") store.event(admission.id, "cancelled", { run: row.run });
      else if (["done", "failed"].includes(row.state)) {
        store.event(admission.id, "failure", { code: "TemporaryOutcomeUnavailable", stage: "request.status" });
      } else {
        store.event(admission.id, "detached", {
          code: "TemporaryDetached",
          stage: "request.status",
          retryAt: Date.now() + 30000,
        });
      }
      return;
    }
    if (admission.input === null) throw new Error("Temporary input is unavailable");
    const input = JSON.parse(admission.input);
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
    const service = store.grant(admission.id);
    stage = "request.ready";
    typing = setInterval(() => {
      if (!signal.aborted) void api.channels.showTyping(context.channel).catch(() => {});
    }, 8000);
    void api.channels.showTyping(context.channel).catch(() => {});
    signal.throwIfAborted();
    if (store.last(admission.id, "abort_requested")) return;
    store.event(admission.id, "invocation_attempted");
    await runAgent({
      ...invocation,
      input: admission.input,
      service,
      observe: async (event) => {
        if (event.type === "diagnostic") {
          store.event(admission.id, "diagnostic", { code: event.code, level: event.level }, event);
          if (event.level !== "debug" || Deno.args.includes("--debug")) {
            console.error(`[${admission.id}] ${JSON.stringify(event)}`);
          }
        } else {
          const { frame, messages } = render(
            event.value,
            event.type === "result",
            !!store.last(
              admission.id,
              "delivery_attempt",
              "execution",
              String((event.value as { execution?: unknown })?.execution),
            ),
          );
          if (frame.type === "start" && frame.root) {
            if (
              branch !== undefined && branch !== frame.branch || frame.execution !== `${admission.id}/${frame.branch}`
            ) throw new Error("root execution changed");
            branch = frame.branch;
            if (frame.persist && !store.last(admission.id, "application_accepted")) {
              store.event(admission.id, "application_accepted", { run: frame.run, branch });
            }
          }
          if (
            event.type === "result" && branch !== undefined && frame.execution !== `${admission.id}/${branch}`
          ) throw new Error("terminal result has the wrong execution");
          for (const message of messages) await store.deliver(admission.id, message, context.channel, api, signal);
        }
      },
    });
    store.event(admission.id, "delivered");
  } catch (error) {
    const timeout = signal.aborted && signal.reason?.name === "TimeoutError";
    if (signal.aborted && !timeout || !abort && store.last(admission.id, "abort_requested")) return;
    store.event(
      admission.id,
      abort ||
        timeout && policy && store.last(admission.id, "invocation_attempted") && Date.now() < admission.grantExpiresAt
        ? "detached"
        : "failure",
      {
        stage,
        branch,
        retryAt: Date.now() + 30000,
        code: abort
          ? "AbortUnconfirmed"
          : error instanceof Error
          ? "code" in error ? String(error.code) : error.name
          : "UnknownFailure",
      },
      {
        message: error instanceof Error ? error.message : String(error),
        detail: error instanceof AgentError ? error.detail : error instanceof Error ? error.stack : undefined,
        context: error instanceof AgentError ? error.context : undefined,
      },
    );
    console.error(
      `[${admission.id}] ${
        JSON.stringify(error instanceof Error ? error.message : String(error))
      }\nInspect with: agc incident ${admission.id}`,
    );
    if (!abort && (branch === undefined || timeout)) {
      await api.channels.createMessage(context.channel, {
        content: `Request ${timeout ? "detached" : "failed"}: ${
          String(error instanceof Error ? error.message : error).slice(0, 1200)
        }\n-# incident ${admission.id}`,
        allowed_mentions: { parse: [] },
      }).catch(console.error);
    }
  } finally {
    clearInterval(typing);
  }
}
