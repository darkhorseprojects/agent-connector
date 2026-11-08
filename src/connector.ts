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
import { diagnostic, formatDiagnostic, Outcome, runAgent, temporaryWorkers } from "./agent.ts";
import { type ConnectorConfig, invocationConfig, optionValues, parseConfig } from "./config.ts";
import { join } from "node:path";
import { deriveThreadTitle, splitDiscordMessages } from "./discord/format.ts";
import { inspections } from "./discord/credentials.ts";
import { route, selectPolicy } from "./route.ts";
import { type Request, Store } from "./store.ts";
import { Capabilities } from "./capabilities.ts";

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
  using store = new Store(config, true);
  using temporary = new Store(config, false);
  using lock = await Deno.open(join(config.directory, ".agc", "connector.lock"), {
    create: true,
    write: true,
    mode: 0o600,
  });
  if (!await lock.tryLock(true)) throw new Error("Connector is already running for this instance");
  const rest = new REST({ version: "10", retries: 0 }).setToken(token);
  const api = new API(rest);
  await using capabilities = new Capabilities(config.identity.application, api);
  const gateway = new WebSocketManager({
    token,
    rest,
    intents: GatewayIntentBits.Guilds | GatewayIntentBits.GuildMessages | GatewayIntentBits.DirectMessages |
      GatewayIntentBits.MessageContent,
  });
  const parents = new Map<string, string | null>();
  const observations = new Map<string, { abort: boolean; controller: AbortController; store: Store }>();
  const sessions = new Map<string, Record<string, unknown>>();
  const retryAt = new Map<string, number>();

  const observe = (key: string, abort = false, timeout = config.limits.observation_ms, ledger = store) => {
    observations.get(key)?.controller.abort();
    if (
      !abort &&
      [...observations.entries()].filter(([request, item]) =>
          !item.abort && !item.controller.signal.aborted && !item.store.request(request)?.facts.application_accepted
        ).length >= config.concurrency
    ) return;
    const controller = new AbortController();
    observations.set(key, { abort, controller, store: ledger });
    return {
      controller,
      signal: AbortSignal.any([controller.signal, ...(timeout ? [AbortSignal.timeout(timeout)] : [])]),
      [Symbol.dispose]() {
        if (observations.get(key)?.controller === controller) observations.delete(key);
        drain();
      },
    };
  };
  const drain = () => {
    for (const ledger of [store, temporary]) {
      for (const admission of ledger.open()) {
        const { abort, observationKey: key } = admission;
        if (abort) observations.get(admission.id)?.controller.abort();
        if (abort && admission.facts.failure?.stage === "request.abort") continue;
        if (Date.now() < (retryAt.get(admission.id) ?? 0)) continue;
        if (!admission.ready || observations.has(key)) continue;
        const observing = observe(key, abort, abort ? config.limits.stop_ms : config.limits.observation_ms, ledger);
        if (!observing) continue;
        void execute(admission, config, api, ledger, sessions, observing.signal, abort, capabilities)
          .catch((error) => console.error(formatDiagnostic(diagnostic(error))))
          .finally(() => {
            retryAt.set(admission.id, Date.now() + 1000);
            observing[Symbol.dispose]();
          });
      }
    }
  };

  const deliver = () => {
    void Promise.all([store.flush(api), temporary.flush(api)])
      .catch((error) => console.error(formatDiagnostic(diagnostic(error))));
  };
  store.addEventListener("delivery", deliver);
  temporary.addEventListener("delivery", deliver);
  setInterval(drain, 250);
  setInterval(deliver, 250);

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
      using observing = observe(`catalog:${member}:${context.channel}`, false, 2000);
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
          }),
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
    const request = command
      ? selected.policy &&
        { input: ["agent", "queue"].includes(action) ? String(args.prompt ?? "").trim() : "", createThread: false }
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
      using observing = observe(source.id);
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
        });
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
              ? item.facts.failure && !observations.has(item.observationKey) ? "paused; retry /abort" : "interrupting"
              : observations.has(item.id)
              ? "active"
              : item.detached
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
          attachments,
          AbortSignal.any(config.limits.observation_ms ? [AbortSignal.timeout(config.limits.observation_ms)] : []),
        ),
      }),
      at: new Date(command ? DiscordSnowflake.timestampFrom(source.id) : source.timestamp).toISOString(),
    };
    if (store.open().length + temporary.open().length >= config.limits.pending_requests) {
      throw new Error("Queue capacity exceeded");
    }
    const admitted = ledger.admit({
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
    }, `${command ? "interaction" : "message"}:${config.identity.application}:${source.id}`);
    if (action !== "queue" && view === "agent") {
      let latest = { id: admitted, message: context.message };
      for (const owner of [store, temporary]) {
        const candidate = owner.latest(context);
        if (candidate && BigInt(candidate.message) > BigInt(latest.message)) latest = candidate;
      }
      if (latest.id !== admitted) {
        ledger.event(admitted, "abort_requested", { replacement: latest.id });
      } else {
        for (const owner of [store, temporary]) {
          for (const previous of owner.open(context)) {
            if (
              previous.id !== admitted && !previous.facts.abort_requested &&
              previous.source.view === "agent" &&
              (previous.source.replace || previous.facts.preparation_started) &&
              BigInt(previous.context.message) < BigInt(context.message)
            ) {
              owner.event(previous.id, "abort_requested", { replacement: admitted });
            }
          }
        }
      }
    }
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
    drain();
    deliver();
  });
  gateway.on(WebSocketShardEvents.Resumed, drain);
  await gateway.connect();
  await new Promise<never>(() => {});
}

export async function execute(
  admission: Request,
  config: ConnectorConfig,
  api: API,
  store: Store,
  sessions: Map<string, Record<string, unknown>>,
  signal: AbortSignal,
  abort: boolean,
  capabilities: Capabilities,
) {
  let stage = abort ? "request.abort" : "message.prepare";
  const context = { ...store.context(admission) };
  const policy = config.agents[admission.context.policy];
  const typing = new AbortController();
  try {
    signal.throwIfAborted();
    if (abort && !admission.facts.invocation_attempted) {
      store.event(admission.id, "cancelled");
      return;
    }
    store.authorize(admission.id, false);
    const invocation = {
      agent: policy,
      context,
      override: admission.overrides,
      view: admission.source.view,
      signal,
    };
    if (abort && !admission.persistent) {
      const worker = temporaryWorkers.get(admission.id);
      if (!worker) throw new Error("Temporary worker is unavailable; execution cannot be reattached or reconciled.");
      worker.kill("SIGTERM");
      await worker.status;
      store.event(admission.id, "cancelled", { state: "cancelled" });
      return;
    }
    if (abort) {
      const receipt = z.object({ script: Id.nullable(), state: z.enum(["cancelled", "completed"]) }).parse(
        await runAgent({
          ...invocation,
          input: { request: admission.id, reason: "requested by the caller" },
          entry: "abort",
        }),
      );
      store.event(admission.id, "cancelled", receipt);
      return;
    }
    if (!admission.facts.invocation_attempted) store.prepare(admission.id);
    if (admission.input === null) throw new Error("Temporary input is unavailable");
    const input = JSON.parse(admission.input);
    if (admission.context.caller) {
      const caller = admission.context.caller;
      const directories = await Promise.all(
        Object.values(config.peers).map(async (peer) => ({ ...peer, directory: await Deno.realPath(peer.directory) })),
      );
      const grant = directories.find((peer) => peer.directory === caller?.agent);
      if (!grant || input.code && !grant.code) throw new Error("target peer authority is not granted");
      const source = caller.agent;
      using origin = new Store(parseConfig(await Deno.readTextFile(join(source, "ac.yaml")), source), true);
      origin.authorize(caller.request);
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
            input: { records },
            signal,
          }),
        );
        if (receipt.events.length !== records.length) throw new Error("Invalid context receipt");
      }
      const head = page.at(-1)?.id ?? context.message;
      store.advance(lane, BigInt(head) > BigInt(context.message) ? head : context.message);
    }
    stage = "request.ready";
    signal.throwIfAborted();
    if (store.last(admission.id, "abort_requested")) return;
    store.event(admission.id, "invocation_attempted");
    stage = "request.observe";
    if (!admission.facts.invocation_attempted) {
      void api.channels.showTyping(context.channel, {
        signal: AbortSignal.any([signal, typing.signal, AbortSignal.timeout(2000)]),
      }).catch(() => {});
    }
    const observing: NonNullable<Parameters<typeof runAgent>[0]["observe"]> = (event) => {
      if (event.type === "stderr") {
        if (Deno.args.includes("--debug")) console.error(event.text);
      } else {
        stage = "message.stage";
        const frame = store.present(admission.id, event.value);
        if (frame?.diagnostic) {
          console.error(
            formatDiagnostic(
              frame.diagnostic,
              admission.id,
              `execution event=${frame.sequence} owner=${frame.script ?? frame.root} kind=${frame.kind}`,
            ),
          );
        }
        stage = "request.observe";
      }
    };
    if (!admission.persistent && admission.facts.invocation_attempted) {
      store.event(admission.id, "observation_lost");
      return;
    }
    const value = Outcome.parse(
      await runAgent({
        ...invocation,
        entry: "self",
        request: admission.id,
        input: admission.facts.application_accepted ? { request: admission.id } : input,
        after: store.sequence(admission.id),
        store: admission.facts.application_accepted?.store,
        expires: admission.grantExpiresAt,
        capability: capabilities.grant(store, admission.id, config.credentialDirectory ?? config.directory),
        observe: observing,
      }),
    );
    const accepted = store.request(admission.id)!.facts.application_accepted;
    if (!accepted || accepted.task !== value.script || accepted.store !== value.store) {
      throw new Error("Execution outcome does not match admission");
    }
    store.event(admission.id, "delivered");
    return value;
  } catch (error) {
    const timeout = signal.aborted && signal.reason?.name === "TimeoutError";
    if (
      signal.aborted && !timeout || !abort &&
        (store.last(admission.id, "abort_requested") || store.last(admission.id, "failure"))
    ) return;
    const failure = diagnostic(error);
    store.event(admission.id, "diagnostic", { ...failure, level: "error", context: { ...failure.context, stage } });
    if (!abort && timeout && store.last(admission.id, "invocation_attempted")) {
      if (Deno.args.includes("--debug")) console.error(formatDiagnostic(failure, admission.id, stage));
      store.event(admission.id, "observation_detached");
      if (!admission.persistent) store.event(admission.id, "observation_lost");
      return;
    }
    if (
      !abort && admission.persistent && stage === "request.observe" &&
      ["ProcessFailure", "CapabilityOwnerLost"].includes(failure.code)
    ) {
      store.event(admission.id, "observation_detached");
      console.error(formatDiagnostic(failure, admission.id, stage));
      return;
    }
    if (abort) {
      store.event(admission.id, "failure", { stage, code: failure.code }, failure);
      console.error(formatDiagnostic(failure, admission.id, stage));
      if (!admission.persistent) store.event(admission.id, "observation_lost");
      return;
    }
    store.event(admission.id, "failure", { stage, code: failure.code }, failure);
    console.error(formatDiagnostic(failure, admission.id, stage));
    store.stage(
      admission.id,
      splitDiscordMessages(JSON.stringify({ error: failure }, null, 2), 1800, "json").map((part, index) => ({
        key: `${admission.id}:failure:${index}`,
        content: `${part.content}\n-# incident ${admission.id}`,
        persistent: admission.persistent,
      })),
      context.channel,
    );
  } finally {
    typing.abort();
  }
}
