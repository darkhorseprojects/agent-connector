import {
  type Attachment,
  type AutocompleteInteraction,
  type ChatInputCommandInteraction,
  Client,
  Events,
  GatewayIntentBits,
  type Message,
  MessageFlags,
  Partials,
} from "discord.js";
import { ByteSliceStream } from "@std/streams/byte-slice-stream";
import { Effect, Stream } from "effect";
import { modelCatalog, runAgent } from "./agent.ts";
import { type ConnectorConfig, type InvocationContext, invocationInput, optionValues } from "./config.ts";
import { deriveThreadTitle } from "./discord/format.ts";
import { DiscordRenderer, type RenderTarget } from "./discord/renderer.ts";
import { OperatorLog } from "./diagnostics.ts";
import { route, selectPolicy } from "./route.ts";
import { type Admission, Store } from "./store.ts";

async function loadImages(
  attachments: readonly Pick<Attachment, "contentType" | "size" | "url">[],
  signal: AbortSignal,
) {
  if (attachments.length > 4) throw new Error("too many image attachments");
  const images: { type: string; data: string }[] = [];
  let total = 0;
  for (const attachment of attachments) {
    const type = attachment.contentType;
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
      await new Response(response.body.pipeThrough(new ByteSliceStream(0, remaining))).arrayBuffer(),
    );
    if (!data.length || data.length > remaining) throw new Error("invalid image length");
    if (
      type === "image/png" && data.subarray(0, 8).toHex() !== "89504e470d0a1a0a" ||
      type === "image/jpeg" && (data[0] !== 0xff || data[1] !== 0xd8 || data[2] !== 0xff) ||
      type === "image/webp" &&
        (new TextDecoder().decode(data.slice(0, 4)) !== "RIFF" ||
          new TextDecoder().decode(data.slice(8, 12)) !== "WEBP")
    ) throw new Error("invalid image signature");
    total += data.length;
    images.push({ type: type!, data: data.toBase64() });
  }
  return images;
}

type Prepared = { input: string; context: InvocationContext };

export async function runConnector(options: { token: string; config: ConnectorConfig }, external: AbortSignal) {
  const stop = new AbortController();
  const signal = AbortSignal.any([external, stop.signal]);
  const config = options.config;
  const store = new Store(config.directory);
  const client = new Client({
    intents: GatewayIntentBits.Guilds | GatewayIntentBits.GuildMessages | GatewayIntentBits.DirectMessages |
      GatewayIntentBits.MessageContent,
    partials: [Partials.Channel],
  });
  const log = new OperatorLog();
  const active = new Map<string, { lane: string; abort: boolean; controller: AbortController; done: Promise<void> }>();
  const models = new Map<string, { controller: AbortController; done: Promise<void> }>();
  const buffered = new Map<string, Message | ChatInputCommandInteraction>();
  const retryChannels = new Set<string>();
  const sessions = new Map<string, Record<string, unknown>>();
  let catchingUp = true;
  let scanning = false;
  let connection = 0;

  const drain = () => {
    if (signal.aborted || catchingUp) return;
    const admissions = store.open();
    const blocked = new Set(
      admissions.filter((item) => store.last(item.id, "abort_requested"))
        .map((item) => JSON.stringify([item.context.policy, item.context.member, item.source.channel])),
    );
    const seen = new Set<string>();
    for (const admission of admissions) {
      const lane = JSON.stringify([admission.context.policy, admission.context.member, admission.source.channel]);
      const abort = !!store.last(admission.id, "abort_requested");
      const key = abort ? `${admission.id}:abort` : admission.id;
      if (abort) active.get(admission.id)?.controller.abort();
      if (active.has(key)) continue;
      if (!abort) {
        if (seen.has(lane)) continue;
        seen.add(lane);
        if (
          blocked.has(lane) ||
          [...active.values()].filter((item) => !item.abort && !item.controller.signal.aborted).length + models.size >=
            config.concurrency ||
          [...active.values()].some((item) => item.lane === lane && !item.controller.signal.aborted) ||
          admission.source.interrupts?.some((id) => !store.last(id, "cancelled"))
        ) continue;
      }
      if ((store.last<{ retryAt: number }>(admission.id, "detached")?.retryAt ?? 0) > Date.now()) continue;
      // Abort bypasses occupied observation slots; replacements wait for its durable acknowledgement.
      const controller = new AbortController();
      const lifetime = AbortSignal.timeout(abort ? config.limits.stopMs : config.limits.lifetimeMs);
      const observing = AbortSignal.any([signal, controller.signal, lifetime]);
      const done = execute(admission, config, client, store, log, sessions, observing, abort)
        .catch(console.error).finally(() => {
          active.delete(key);
          drain();
        });
      active.set(key, { lane, abort, controller, done });
    }
  };

  const receive = async (source: Message | ChatInputCommandInteraction, bufferedLive = false) => {
    if (signal.aborted) return;
    const command = "commandName" in source;
    if (catchingUp && !bufferedLive) {
      if (command || route(config, source)) {
        if (buffered.size >= config.limits.pendingRequests) {
          if (command) await source.reply({ content: "Queue capacity exceeded.", flags: MessageFlags.Ephemeral });
          else await source.reply({ content: "Queue capacity exceeded.", allowedMentions: { parse: [] } });
          return;
        }
        if (command) await source.deferReply({ flags: MessageFlags.Ephemeral });
        buffered.set(source.id, source);
      }
      return;
    }
    const parent = source.channel?.isThread() ? source.channel.parentId ?? undefined : undefined;
    const member = command ? source.user.id : source.author.id;
    const selected = selectPolicy(config, member, source.channelId, parent, source.guildId ?? undefined);
    const action = command ? source.commandName : "message";
    const subcommand = command && action === "queue" ? source.options.getSubcommand() : undefined;
    if (command && (action === "abort" || action === "queue" && subcommand !== "add")) {
      if (!selected.policy) throw new Error("This command is not configured here.");
      if (!source.deferred) await source.deferReply({ flags: MessageFlags.Ephemeral });
      const requests = store.open().filter((item) =>
        item.context.member === member && item.context.policy === selected.policy &&
        (item.source.channel === source.channelId ||
          store.last<{ channel: string }>(item.id, "thread_ready")?.channel === source.channelId)
      );
      if (subcommand === "list") {
        await source.editReply(
          requests.length
            ? requests.map((item) =>
              `${item.id} · ${
                store.last(item.id, "abort_requested")
                  ? "interrupting"
                  : active.has(item.id)
                  ? "active"
                  : store.last(item.id, "detached")
                  ? "detached"
                  : "queued"
              }`
            ).join("\n").slice(0, 2000)
            : "Queue is empty.",
        );
      } else {
        const id = action === "queue" ? source.options.getString("request", true) : undefined;
        const targets = requests.filter((item) =>
          id
            ? item.id === id
            : item.source.interrupts !== undefined || active.has(item.id) || !!store.last(item.id, "prepared")
        );
        if (id && !targets.length) throw new Error("Request is not in your queue.");
        for (const item of targets) store.event(item.id, "abort_requested", { member });
        await source.editReply(
          targets.length ? "Interruption requested. Performed effects are not rolled back." : "Nothing running here.",
        );
        drain();
      }
      return;
    }
    if (command && !["agent", "queue", "reset", "commit"].includes(action)) return;
    const request = command
      ? selected.policy && {
        policy: selected.policy,
        input: ["agent", "queue"].includes(action) ? source.options.getString("prompt")?.trim() ?? "" : "",
        createThread: false,
      }
      : route(config, source);
    if (!request) {
      if (command) throw new Error("This command is not configured here.");
      return;
    }
    const policy = config.agents[request.policy];
    if (command && !source.deferred) await source.deferReply({ flags: MessageFlags.Ephemeral });
    const context = {
      application: config.identity.application,
      policy: request.policy,
      member,
      channel: source.channelId,
      guild: source.guildId ?? undefined,
      message: source.id,
    };
    const session = JSON.stringify([context.application, context.policy, member, context.channel]);
    if (command && action === "reset") {
      sessions.delete(session);
      await source.editReply("Restored ac.yaml defaults here. History and world files are unchanged.");
      return;
    }
    const image = command ? source.options.getAttachment("image") : undefined;
    if (image && !policy.images) throw new Error("This agent does not accept images.");
    const attachments = command
      ? image ? [image] : []
      : policy.images
      ? [...source.attachments.values()].filter((item) => item.contentType?.startsWith("image/"))
      : [];
    const values: Record<string, unknown> = {};
    if (command && ["agent", "queue"].includes(action)) {
      for (const option of source.options.data.flatMap((item) => item.options ?? [item])) {
        if (!["prompt", "image"].includes(option.name)) values[option.name] = option.value;
      }
    }
    optionValues(policy, values);
    if (command && action === "agent" && !request.input && !image) {
      for (const name of Object.keys(values)) {
        const field = policy.parameters.find((item) => item.name === name)!;
        if (!field.path.startsWith("config.") && field.path !== "input.persist") {
          throw new Error(`${name} requires an inquiry.`);
        }
      }
      const settings = { ...sessions.get(session), ...values };
      sessions.set(session, settings);
      await source.editReply(
        policy.parameters.map((field) =>
          `${field.name}: ${
            Object.hasOwn(settings, field.name) ? String(settings[field.name]) : String(policy.defaults[field.name])
          }`
        ).join("\n") + "\nApplies here · /reset restores defaults.",
      );
      return;
    }
    if (command && action === "queue" && !request.input && !image) {
      throw new Error("Provide a prompt or image to queue.");
    }
    const lane = JSON.stringify([request.policy, member, source.channelId]);
    const open = store.open();
    if (
      open.filter((item) =>
        !store.last(item.id, "started") &&
        !(action !== "queue" && item.source.interrupts !== undefined && item.context.policy === request.policy &&
          item.context.member === member && item.source.channel === source.channelId)
      ).length >= config.limits.pendingRequests
    ) {
      throw new Error("Queue capacity exceeded; request rejected.");
    }
    const overrides = optionValues(policy, { ...sessions.get(session), ...values });
    let kind: Admission["source"]["kind"] = "text";
    let code: string | undefined;
    const opening = /^(`{3,})janet[ \t]*(?:\r?\n|$)/.exec(request.input);
    const closing = opening && new RegExp("^[ \\t]*`{" + opening[1].length + ",}[ \\t]*$", "m");
    const fenced = /^(`{3,})janet[ \t]*\r?\n([\s\S]*?)\r?\n\1[ \t]*$/.exec(request.input);
    if (fenced && !closing!.test(fenced[2])) {
      if (!fenced[2].trim()) throw new Error("The Janet block is empty.");
      kind = "code";
      code = fenced[2];
    } else if (opening && !closing!.test(request.input.slice(opening[0].length))) {
      throw new Error("Close the standalone Janet block before sending it.");
    }
    if (command && action === "commit") {
      kind = "commit";
      const paths = source.options.getString("paths", true).split(/\r?\n/);
      code = `(commit [${paths.map((path) => JSON.stringify(path)).join(" ")}] ${
        JSON.stringify(source.options.getString("message", true))
      })`;
    }
    if (kind !== "text") {
      if (!policy.user?.members.includes(member)) throw new Error("Direct execution is not granted to you here.");
      if (attachments.length) throw new Error("Direct execution does not accept images.");
      if (kind === "commit" && policy.user.config.commit !== true) {
        throw new Error("Commit is not granted to you here.");
      }
    }
    const prompt = request.input || "Describe the attached image.";
    const input = kind !== "text" ? JSON.stringify({ ...overrides.input, code }) : command
      ? invocationInput(
        policy,
        context,
        prompt,
        await loadImages(attachments, AbortSignal.any([signal, AbortSignal.timeout(config.limits.lifetimeMs)])),
        overrides.input,
      )
      : prompt;
    signal.throwIfAborted();
    const admission = store.admit(
      {
        id: crypto.randomUUID(),
        deployment: policy.deployment,
        grantExpiresAt: Date.now() + config.limits.grantLifetimeMs,
        context,
        input,
        overrides,
        source: {
          command,
          kind,
          ...(action === "queue" ? {} : { interrupts: [] }),
          preferences: { ...sessions.get(session) },
          channel: source.channelId,
          parent,
          createThread: request.createThread,
          attachments: attachments.map((item) => ({
            id: item.id,
            size: item.size,
            contentType: item.contentType ?? null,
          })),
        },
      },
      `${command ? "interaction" : "message"}:${config.identity.application}:${source.id}`,
      [...active].find(([, item]) => item.lane === lane && !item.abort && !item.controller.signal.aborted)?.[0],
    );
    drain();
    if (command) {
      await source.editReply(`${action === "queue" ? "Queued" : "Accepted"} ${admission.id}. Results are posted here.`);
    }
  };

  const catchUp = async () => {
    if (scanning || signal.aborted) return;
    scanning = true;
    const generation = connection;
    try {
      for (const id of new Set([...store.channels(), ...Object.keys(config.policies.channels), ...retryChannels])) {
        try {
          const channel = await client.channels.fetch(id);
          if (signal.aborted) return;
          if (!channel?.isTextBased() || !("messages" in channel)) {
            retryChannels.delete(id);
            continue;
          }
          const page = await channel.messages.fetch({ limit: Math.min(100, config.limits.pendingRequests) });
          if (signal.aborted) return;
          const messages = [...page.values()].sort((a, b) => BigInt(a.id) < BigInt(b.id) ? -1 : 1);
          const head = messages.at(-1);
          if (!head) {
            retryChannels.delete(id);
            continue;
          }
          const cursor = store.cursor(id);
          if (cursor) {
            for (const message of messages) {
              if (BigInt(message.id) <= BigInt(cursor) || buffered.has(message.id)) continue;
              const routed = route(config, message);
              if (!routed) continue;
              store.catchUp(
                {
                  application: config.identity.application,
                  policy: routed.policy,
                  member: message.author.id,
                  channel: id,
                  guild: message.guildId ?? undefined,
                  message: message.id,
                },
                `${message.createdAt.toISOString()} ${message.author.username}: ${routed.input}`,
                `message:${config.identity.application}:${message.id}`,
                config.limits.pendingRequests,
              );
            }
          }
          store.advance(id, head.id);
          retryChannels.delete(id);
        } catch (error) {
          retryChannels.add(id);
          const incident = crypto.randomUUID();
          await log.recordFailure(incident, { code: "CatchUpFailure", message: String(error), stage: `catchup.${id}` });
          console.error(`[${incident}] Catch-up failed for channel ${id}`);
        }
      }
      if (!signal.aborted && client.isReady() && generation === connection) {
        while (buffered.size) {
          const pending = [...buffered.values()].sort((a, b) => BigInt(a.id) < BigInt(b.id) ? -1 : 1);
          for (const source of pending) {
            await receive(source, true).catch(async (error) => {
              console.error(error);
              if ("commandName" in source) await source.editReply(String(error).slice(0, 2000)).catch(console.error);
            });
            buffered.delete(source.id);
          }
        }
        catchingUp = false;
        drain();
      }
    } finally {
      scanning = false;
    }
  };

  client.on(Events.MessageCreate, (message) => {
    void receive(message).catch(console.error);
  });
  client.on(Events.InteractionCreate, (interaction) => {
    if (interaction.isChatInputCommand()) {
      void receive(interaction).catch(async (error) => {
        const content = String(error).slice(0, 2000);
        if (interaction.deferred) await interaction.editReply(content);
        else await interaction.reply({ content, flags: MessageFlags.Ephemeral });
      }).catch(console.error);
    } else if (interaction.isAutocomplete() && ["agent", "queue"].includes(interaction.commandName)) {
      const key = `${interaction.user.id}:${interaction.channelId}`;
      models.get(key)?.controller.abort();
      if (
        !models.has(key) &&
        [...active.values()].filter((item) => !item.abort && !item.controller.signal.aborted).length + models.size >=
          config.concurrency
      ) {
        void interaction.respond([]).catch(console.error);
        return;
      }
      const controller = new AbortController();
      const done = (models.get(key)?.done ?? Promise.resolve()).then(() =>
        autocomplete(interaction, config, log, store, AbortSignal.any([signal, controller.signal]))
      )
        .catch(console.error).finally(() => {
          if (models.get(key)?.controller === controller) models.delete(key);
          drain();
        });
      models.set(key, { controller, done });
    }
  });
  const reconnect = () => {
    connection++;
    catchingUp = true;
    void catchUp().catch(console.error);
  };
  client.on(Events.ClientReady, reconnect);
  client.on(Events.ShardResume, reconnect);
  client.on(Events.ShardDisconnect, () => {
    connection++;
    catchingUp = true;
  });
  const tick = setInterval(() => {
    if (!client.isReady()) return;
    if (catchingUp || retryChannels.size) void catchUp().catch(console.error);
    drain();
  }, 30000);
  try {
    await client.login(options.token);
    console.log(`Connected as ${client.user!.username}`);
    if (!signal.aborted) {
      await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
    }
  } finally {
    stop.abort();
    clearInterval(tick);
    client.removeAllListeners();
    await Promise.allSettled([client.destroy(), ...[...active.values(), ...models.values()].map((item) => item.done)]);
    store.close();
  }
}

async function autocomplete(
  interaction: AutocompleteInteraction,
  config: ConnectorConfig,
  log: OperatorLog,
  store: Store,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const parent = interaction.channel?.isThread() ? interaction.channel.parentId ?? undefined : undefined;
  const selected = selectPolicy(
    config,
    interaction.user.id,
    interaction.channelId,
    parent,
    interaction.guildId ?? undefined,
  );
  if (!selected.policy) return await interaction.respond([]);
  const policy = config.agents[selected.policy];
  const focused = interaction.options.getFocused(true);
  const field = policy.parameters.find((item) => item.name === focused.name);
  if (!field?.autocomplete) throw new Error("autocomplete option is not enabled");
  const scope = store.grant({
    context: {
      application: config.identity.application,
      policy: selected.policy,
      memberId: interaction.user.id,
      channelId: interaction.channelId,
      parentChannelId: parent,
      guildId: interaction.guildId ?? undefined,
    },
    models: [...policy.modelAccess],
    expires: Date.now() + 2000,
    maximumBytes: config.limits.rpcBytes,
    deployment: policy.deployment,
  });
  try {
    const context = {
      application: config.identity.application,
      policy: selected.policy,
      member: interaction.user.id,
      channel: interaction.channelId,
      guild: interaction.guildId ?? undefined,
      message: interaction.id,
    };
    const catalog = await modelCatalog(policy, context, field.autocomplete, {
      directory: config.directory,
      scope,
      maximumBytes: config.limits.rpcBytes,
      timeoutMs: 2000,
    }, signal);
    const query = String(focused.value).toLowerCase();
    const matches = catalog.filter((model) => `${model.ref} ${model.name}`.toLowerCase().includes(query)).slice(0, 25);
    if (matches.some((model) => model.ref.length > 100)) throw new Error("model reference exceeds Discord limit");
    await interaction.respond(matches.map((model) => ({ name: model.ref, value: model.ref })));
  } catch (error) {
    if (signal.aborted) return;
    await log.recordFailure(crypto.randomUUID(), {
      code: "AutocompleteFailure",
      message: String(error),
      policy: selected.policy,
      stage: "models.catalog",
    });
    await interaction.respond([]);
  } finally {
    store.revoke(scope);
  }
}

async function execute(
  admission: Admission,
  config: ConnectorConfig,
  client: Client,
  store: Store,
  log: OperatorLog,
  sessions: Map<string, Record<string, unknown>>,
  signal: AbortSignal,
  abort: boolean,
) {
  let stage = abort ? "request.abort" : "message.prepare";
  let branch: number | undefined;
  let prepared = store.last<Prepared>(admission.id, "prepared");
  let typing: ReturnType<typeof setInterval> | undefined;
  let delivery: Promise<unknown> = Promise.resolve();
  let traceback: string | undefined;
  try {
    signal.throwIfAborted();
    const policy = config.agents[admission.context.policy];
    if (
      !policy ||
      selectPolicy(
          config,
          admission.context.member,
          admission.source.channel,
          admission.source.parent,
          admission.context.guild,
        ).policy !== admission.context.policy
    ) throw new Error("Saved request is no longer authorized here.");
    if (policy.deployment !== admission.deployment) {
      throw new Error("Saved deployment changed; inspect the original request.");
    }
    if (admission.source.kind !== "text" && !policy.user?.members.includes(admission.context.member)) {
      throw new Error("Saved user authority revoked");
    }
    const decoder = new TextDecoder("utf-8", { fatal: true });
    if (abort) {
      if (store.last(admission.id, "started")) {
        if (!policy.durable) throw new Error("Cannot confirm interruption of a non-durable execution");
        const output = await Effect.runPromise(
          Stream.runFold(
            runAgent({
              agent: policy,
              context: prepared!.context,
              input: JSON.stringify({ request: admission.id, reason: "requested by the caller" }),
              override: admission.overrides.config,
              entry: "abort",
              view: admission.source.kind === "text" ? "agent" : "user",
            }),
            () => "",
            (text, event) => event.type === "result" ? decoder.decode(event.output) : text,
          ),
          { signal },
        );
        const receipt = JSON.parse(output);
        if (!["cancelled", "completed"].includes(receipt.state) || !Number.isSafeInteger(receipt.run)) {
          throw new Error("Invalid abort acknowledgement");
        }
        store.event(admission.id, "cancelled", receipt);
      } else store.event(admission.id, "cancelled");
      return;
    }
    if (store.last(admission.id, "started") && (!policy.durable || JSON.parse(prepared!.input).persist === false)) {
      throw new Error("AMBIGUOUS: interrupted nonpersistent execution cannot be replayed.");
    }
    if (!prepared) {
      let channel = admission.source.channel;
      if (admission.source.createThread) {
        const saved = store.last<{ channel: string }>(admission.id, "thread_ready");
        if (saved) channel = saved.channel;
        else {
          const origin = await client.channels.fetch(channel);
          if (!origin?.isTextBased() || !("messages" in origin)) {
            throw new Error("Thread source channel is unavailable.");
          }
          const source = await origin.messages.fetch(admission.context.message);
          if (source.hasThread) {
            const thread = await client.channels.fetch(source.id);
            if (!thread?.isThread() || thread.parentId !== admission.source.channel) {
              throw new Error("Existing message thread is unavailable.");
            }
            channel = thread.id;
          } else {
            if (store.last(admission.id, "thread_attempt")) {
              throw new Error("AMBIGUOUS thread creation: inspect before retrying.");
            }
            store.event(admission.id, "thread_attempt");
            channel = (await source.startThread({
              name: deriveThreadTitle(admission.input),
              autoArchiveDuration: 60,
              reason: "Agent Connector request",
            })).id;
          }
          store.event(admission.id, "thread_ready", { channel });
        }
      }
      const attachments: Attachment[] = [];
      if (!admission.source.command && admission.source.attachments.length) {
        const origin = await client.channels.fetch(admission.source.channel);
        if (!origin?.isTextBased() || !("messages" in origin)) throw new Error("Image source is unavailable.");
        const source = await origin.messages.fetch(admission.context.message);
        for (const item of admission.source.attachments) {
          const current = source.attachments.get(item.id);
          if (!current) throw new Error("The queued image no longer exists.");
          attachments.push(current);
        }
      }
      const context = { ...admission.context, channel };
      let input = admission.source.command || admission.source.kind !== "text" ? admission.input : invocationInput(
        policy,
        context,
        admission.input,
        await loadImages(attachments, signal),
        admission.overrides.input,
      );
      if (policy.input) {
        const value = JSON.parse(input);
        if (admission.source.history?.length) {
          value.text = `## Catch-up and interrupted inputs\n\n${
            admission.source.history.join("\n\n")
          }\n\n## Inquiry\n\n${value.text}`;
        }
        if (policy.durable) value.request = admission.id;
        input = JSON.stringify(value);
      } else if (admission.source.history?.length) input = `${admission.source.history.join("\n\n")}\n\n${input}`;
      prepared = { context, input };
      signal.throwIfAborted();
      store.event(admission.id, "prepared", prepared);
    }
    const context = prepared.context;
    if (admission.source.createThread) {
      const session = JSON.stringify([context.application, context.policy, context.member, context.channel]);
      if (!sessions.has(session)) sessions.set(session, { ...admission.source.preferences });
    }
    const destination = await client.channels.fetch(context.channel);
    if (!destination?.isSendable()) throw new Error("Saved output channel is unavailable.");
    const remaining = admission.grantExpiresAt - Date.now();
    if (remaining <= 0) throw new Error("Request capability lifetime expired");
    const scope = store.grant({
      request: admission.id,
      models: [...policy.modelAccess],
      expires: admission.grantExpiresAt,
      maximumBytes: config.limits.rpcBytes,
      deployment: policy.deployment,
      context: {
        application: context.application,
        policy: context.policy,
        memberId: context.member,
        channelId: context.channel,
        guildId: context.guild,
        parentChannelId: admission.source.createThread ? admission.source.channel : admission.source.parent,
        messageId: admission.source.command ? undefined : context.message,
        messageChannelId: admission.source.command ? undefined : admission.source.channel,
      },
    });
    stage = "request.ready";
    typing = setInterval(() => {
      if (!signal.aborted) void destination.sendTyping().catch(() => {});
    }, 8000);
    void destination.sendTyping().catch(() => {});
    const counts = new Map<string, number>();
    const target: RenderTarget = {
      send: async (message, event) => {
        signal.throwIfAborted();
        if (store.last(admission.id, "abort_requested")) throw new Error("Observation interrupted before delivery");
        const anchor = event === undefined ? "plain" : String(event);
        const count = (counts.get(anchor) ?? 0) + 1;
        counts.set(anchor, count);
        const key = `${anchor}:${count}`;
        const receipt = store.facts<{ key: string; message: string }>(admission.id, "delivery_ack").find((item) =>
          item.key === key
        );
        if (receipt) return receipt;
        if (
          store.facts<{ key: string }>(admission.id, "delivery_attempt").some((item) => item.key === key)
        ) throw new Error(`AMBIGUOUS delivery ${key}; refusing automatic resend`);
        store.event(admission.id, "delivery_attempt", {
          key,
          event,
          content: message.content,
          channel: context.channel,
        });
        const sent = await destination.send(message);
        store.event(admission.id, "delivery_ack", { key, message: sent.id });
        return sent;
      },
    };
    const renderer = new DiscordRenderer(target, config.limits.outputMessages, policy.durable);
    let terminal: string | undefined;
    signal.throwIfAborted();
    if (store.last(admission.id, "abort_requested")) return;
    store.event(admission.id, "started");
    signal.throwIfAborted();
    if (store.last(admission.id, "abort_requested")) return;
    await Effect.runPromise(
      Stream.runForEach(
        runAgent({
          agent: policy,
          context,
          input: prepared.input,
          override: admission.overrides.config,
          view: admission.source.kind === "text" ? "agent" : "user",
          service: {
            directory: config.directory,
            scope,
            maximumBytes: config.limits.rpcBytes,
            timeoutMs: Math.min(remaining, config.limits.lifetimeMs),
          },
        }),
        (event) =>
          Effect.tryPromise({
            try: async () => {
              if (event.type === "log") {
                if (event.stage.endsWith(".begin") || event.stage.endsWith(".end")) {
                  stage = event.stage.slice(0, event.stage.lastIndexOf("."));
                }
              } else if (event.type === "traceback") {
                traceback = event.message;
              } else {
                const text = decoder.decode(event.output, { stream: event.type === "append" });
                if (event.type === "result") {
                  terminal = text;
                } else if (policy.durable) {
                  if (event.type !== "emit") throw new Error("JSON events must use emit frames");
                  delivery = renderer.event(text);
                  const frame = await delivery as Awaited<ReturnType<DiscordRenderer["event"]>>;
                  if (frame.type === "start" && frame.root && frame.persist) {
                    branch = frame.branch;
                    store.event(admission.id, "attached", { run: frame.run, branch });
                  }
                } else if (event.type === "append") renderer.append(text);
                else renderer.write(text);
              }
            },
            catch: (error) => error,
          }),
      ),
      { signal },
    );
    if (terminal === undefined) throw new Error("agent has no terminal result");
    delivery = renderer.result(terminal);
    await delivery;
    store.event(admission.id, "delivered");
  } catch (error) {
    const timeout = signal.aborted && signal.reason?.name === "TimeoutError";
    if (signal.aborted && !timeout || !abort && store.last(admission.id, "abort_requested")) return;
    const policy = config.agents[admission.context.policy];
    if (
      abort || timeout && policy?.durable && store.last(admission.id, "started") &&
        JSON.parse(prepared!.input).persist !== false && Date.now() < admission.grantExpiresAt
    ) {
      store.event(admission.id, "detached", { stage, retryAt: Date.now() + 30000 });
    } else store.event(admission.id, "failure", { stage, message: String(error) });
    await log.recordFailure(admission.id, {
      code: abort
        ? "AbortUnconfirmed"
        : error instanceof Error
        ? "code" in error ? String(error.code) : error.name
        : "UnknownFailure",
      message: String(error),
      detail: traceback,
      policy: admission.context.policy,
      stage,
      branch,
    }).catch(console.error);
    console.error(`[${admission.id}] ${error}\nInspect with: agc incident ${admission.id}`);
    if (!abort) {
      const channel = await client.channels.fetch(prepared?.context.channel ?? admission.source.channel).catch(() =>
        null
      );
      if (channel?.isSendable()) {
        await channel.send({
          content: `Request interrupted. Incident: ${admission.id}`,
          allowedMentions: { parse: [] },
        }).catch(console.error);
      }
    }
  } finally {
    clearInterval(typing);
    await delivery.catch(console.error);
  }
}
