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
  type SendableChannels,
} from "discord.js";
import { ByteSliceStream } from "@std/streams/byte-slice-stream";
import { Cause, Effect, FiberMap, Schedule, Semaphore, Stream } from "effect";
import { modelCatalog, runAgent } from "./agent.ts";
import { type ConnectorConfig, type InvocationContext, invocationInput, optionValues } from "./config.ts";
import { deriveThreadTitle } from "./discord/format.ts";
import { decodeEvent, DiscordRenderer, type RenderTarget } from "./discord/renderer.ts";
import { type DiscordContext, type DiscordRest, DiscordRpcServer } from "./discord/rpc.ts";
import { OperatorLog, type RequestProfile } from "./diagnostics.ts";
import { loadOpenRouterKey } from "./model/auth.ts";
import { ModelProxy } from "./model/proxy.ts";
import { route, selectPolicy } from "./route.ts";
import { type Admission, Store } from "./store.ts";

const attempt = <A>(work: () => Promise<A>) => Effect.tryPromise({ try: work, catch: (error) => error });
const IMAGE_BYTES = 4 * 1024 * 1024;
const IMAGE_COUNT = 4;

async function loadImages(
  attachments: readonly Pick<Attachment, "contentType" | "size" | "url">[],
  signal: AbortSignal,
): Promise<{ type: string; data: string }[]> {
  if (attachments.length > IMAGE_COUNT) throw new Error("too many image attachments");
  const images: { type: string; data: string }[] = [];
  let total = 0;
  for (const attachment of attachments) {
    const type = attachment.contentType;
    if (type !== "image/png" && type !== "image/jpeg" && type !== "image/webp") {
      throw new Error("unsupported image attachment");
    }
    if (!attachment.size || total + attachment.size > IMAGE_BYTES) throw new Error("images exceed 4 MiB");
    const url = new URL(attachment.url);
    if (url.protocol !== "https:" || url.hostname !== "cdn.discordapp.com") {
      throw new Error("invalid image attachment URL");
    }
    let response: Response;
    try {
      response = await fetch(url, { redirect: "error", signal });
    } catch {
      signal.throwIfAborted();
      throw new Error("image download failed");
    }
    if (!response.ok || !response.body) throw new Error(`image download failed: HTTP ${response.status}`);
    const remaining = IMAGE_BYTES - total;
    const data = new Uint8Array(
      await new Response(response.body.pipeThrough(new ByteSliceStream(0, remaining))).arrayBuffer(),
    );
    const diagnostic = `declared=${attachment.size}, downloaded=${data.length}, remaining=${remaining}, content-type=${
      response.headers.get("content-type")
    }, content-length=${response.headers.get("content-length")}`;
    if (!data.length || data.length > remaining) throw new Error(`invalid image length: ${diagnostic}`);
    total += data.length;
    if (
      type === "image/png" && data.subarray(0, 8).toHex() !== "89504e470d0a1a0a" ||
      type === "image/jpeg" && (data[0] !== 0xff || data[1] !== 0xd8 || data[2] !== 0xff) ||
      type === "image/webp" &&
        (new TextDecoder().decode(data.slice(0, 4)) !== "RIFF" ||
          new TextDecoder().decode(data.slice(8, 12)) !== "WEBP")
    ) throw new Error(`image attachment signature is invalid: ${diagnostic}`);
    images.push({ type, data: data.toBase64() });
  }
  return images;
}

type Prepared = {
  deployment: string;
  input: string;
  override: Record<string, unknown>;
  context: InvocationContext;
  grant: DiscordContext;
  invocation: "call" | "invoke" | "commit";
};
type Work = Prepared & {
  id: string;
  receivedAt: number;
  readyAt: number;
  grantExpiresAt: number;
  target?: RenderTarget;
  typingChannel?: SendableChannels;
  stage: string;
  branch?: number;
  run?: number;
  member?: "abort";
};

async function reportIncident(
  target: RenderTarget,
  id: string,
  error: unknown,
  log: OperatorLog,
  work?: Pick<Work, "stage" | "branch"> & { context: Pick<InvocationContext, "policy"> },
): Promise<void> {
  const code = error instanceof Error && "code" in error && typeof error.code === "string"
    ? error.code
    : error instanceof Error
    ? error.name
    : "UnknownFailure";
  const message = error instanceof Error ? error.message : String(error);
  const detail = error instanceof Error && "detail" in error && typeof error.detail === "string"
    ? error.detail
    : undefined;
  await log.recordFailure(id, {
    code,
    message,
    detail,
    policy: work?.context.policy,
    stage: work?.stage,
    branch: work?.branch,
  })
    .catch(() => console.error(`[${id}] Operator log write failed`));
  console.error(`[${id}] ${code}: ${message}\nInspect with: agc incident ${id}`);
  await target.send({ content: `Request interrupted. Incident: ${id}`, allowedMentions: { parse: [] } })
    .catch(() => console.error(`[${id}] Incident delivery failed`));
}

export function runConnector(options: { token: string; config: ConnectorConfig }) {
  return Effect.gen(function* () {
    const config = options.config;
    const store = yield* Effect.acquireRelease(
      Effect.sync(() => new Store(config.directory)),
      (store) => Effect.sync(() => store.close()),
    );
    const client = yield* Effect.acquireRelease(
      Effect.sync(() =>
        new Client({
          intents: GatewayIntentBits.Guilds | GatewayIntentBits.GuildMessages | GatewayIntentBits.DirectMessages |
            GatewayIntentBits.MessageContent,
          partials: [Partials.Channel],
        })
      ),
      (client) => Effect.sync(() => client.destroy()),
    );
    const rpc = yield* Effect.acquireRelease(
      Effect.sync(() =>
        new DiscordRpcServer(
          client.rest as unknown as DiscordRest,
          config.limits.rpcBytes,
          store,
        )
      ),
      (rpc) => Effect.promise(() => rpc.close()),
    );
    const key = Object.values(config.agents).some((agent) => agent.modelAccess.size)
      ? yield* attempt(loadOpenRouterKey)
      : undefined;
    const models = key
      ? yield* Effect.acquireRelease(
        Effect.sync(() => new ModelProxy(key)),
        (models) => Effect.promise(() => models.close()),
      )
      : undefined;
    const log = new OperatorLog();
    yield* Effect.promise(() => log.record("connector", "connector.started"));
    const fibers = yield* FiberMap.make<string>();
    const submit = yield* FiberMap.runtime(fibers)<never>();
    const semaphore = Semaphore.makeUnsafe(config.concurrency);
    const active = new Set<string>();
    const attempted = new Set<string>();
    const buffered = new Map<string, Message>();
    const blocked = new Set<string>();
    const sessionOptions = new Map<string, Record<string, unknown>>();
    let catchingUp = true;
    let scanning = false;
    let connection = 0;

    const drain = () => {
      if (catchingUp) return;
      const seen = new Set<string>();
      for (const admission of store.open()) {
        if (
          store.last(admission.id, "abort_requested") &&
          (admission.source.member === "commit" || !config.agents[admission.context.policy]?.durable ||
            !store.last(admission.id, "started"))
        ) {
          store.event(admission.id, "cancelled");
          continue;
        }
        const lane = JSON.stringify([admission.context.policy, admission.context.member, admission.source.channel]);
        if (seen.has(lane)) continue;
        seen.add(lane);
        if (
          blocked.has(admission.source.channel) || active.has(lane) || attempted.has(admission.id) ||
          active.size >= config.concurrency
        ) continue;
        active.add(lane);
        attempted.add(admission.id);
        let work: Work | undefined;
        const owned = Effect.tryPromise({
          try: (signal) => {
            if (store.last(admission.id, "abort_requested")) {
              const prepared = store.last<Prepared>(admission.id, "prepared")!;
              return Promise.resolve({
                ...prepared,
                id: admission.id,
                member: "abort" as const,
                input: JSON.stringify({ request: admission.id, reason: "requested by the caller" }),
                receivedAt: performance.now(),
                readyAt: performance.now(),
                stage: "request.abort",
                grantExpiresAt: Date.now() + config.limits.stopMs,
              });
            }
            return prepareRequest(admission, config, client, store, signal).then((prepared) => {
              if (admission.source.createThread && prepared.context.channel !== admission.source.channel) {
                const thread = JSON.stringify([
                  prepared.context.application,
                  prepared.context.policy,
                  prepared.context.member,
                  prepared.context.channel,
                ]);
                if (!sessionOptions.has(thread)) {
                  sessionOptions.set(thread, { ...admission.source.preferences });
                }
              }
              return prepared;
            });
          },
          catch: (error) => error,
        }).pipe(
          Effect.flatMap((prepared) => {
            work = prepared;
            return semaphore.withPermits(1)(task(prepared, config, rpc, models, log, store));
          }),
          Effect.timeout(config.limits.lifetimeMs),
          Effect.scoped,
          Effect.matchCauseEffect({
            onFailure: (cause) => {
              if (Cause.hasInterruptsOnly(cause)) return Effect.void;
              const error = Cause.squash(cause);
              if (
                Cause.isTimeoutError(error) && config.agents[admission.context.policy]?.durable &&
                work?.member !== "abort" && admission.source.member !== "commit" &&
                store.last(admission.id, "started") &&
                JSON.parse(store.last<Prepared>(admission.id, "prepared")!.input).persist !== false &&
                Date.now() < admission.grantExpiresAt
              ) {
                store.event(admission.id, "detached", { stage: work?.stage, reason: "observer deadline" });
                active.delete(lane);
                drain();
                return Effect.sleep("30 seconds").pipe(
                  Effect.andThen(Effect.sync(() => attempted.delete(admission.id))),
                );
              }
              store.event(admission.id, "failure", {
                stage: work?.stage ?? "message.prepare",
                message: String(Cause.squash(cause)),
              });
              return attempt(async () => {
                const channel = await client.channels.fetch(work?.context.channel ?? admission.source.channel);
                if (channel?.isSendable()) {
                  await reportIncident(work?.target ?? channel, admission.id, Cause.squash(cause), log, work);
                }
              }).pipe(Effect.orElseSucceed(() => undefined));
            },
            onSuccess: () =>
              Effect.sync(() => {
                if (work?.member === "abort") {
                  store.event(admission.id, "cancelled");
                  return;
                }
              }),
          }),
          Effect.ensuring(Effect.sync(() => {
            active.delete(lane);
            if (store.last(admission.id, "delivered") || store.last(admission.id, "cancelled")) {
              attempted.delete(admission.id);
            }
            drain();
          })),
        );
        submit(admission.id, owned);
      }
    };

    const receive = async (source: Message | ChatInputCommandInteraction, scanned = false) => {
      const command = "commandName" in source;
      if (!command && catchingUp && !scanned) {
        if (route(config, source)) buffered.set(source.id, source);
        return;
      }
      const parent = source.channel?.isThread() ? source.channel.parentId ?? undefined : undefined;
      const selected = selectPolicy(
        config,
        command ? source.user.id : source.author.id,
        source.channelId,
        parent,
        source.guildId ?? undefined,
      );
      if (command && source.commandName === "queue") {
        const operation = source.options.getSubcommand();
        const owned = attempt(async () => {
          if (!selected.policy) throw new Error("This command is not configured here.");
          await source.deferReply({ flags: MessageFlags.Ephemeral });
          const requests = store.open().filter((item) =>
            item.context.member === source.user.id && item.context.policy === selected.policy &&
            (item.source.channel === source.channelId ||
              store.last<{ channel: string }>(item.id, "thread_ready")?.channel === source.channelId)
          );
          if (operation === "list") {
            await source.editReply(
              requests.length
                ? requests.slice(0, config.limits.pendingRequests).map((item) => {
                  const failure = store.last<{ message: string }>(item.id, "failure");
                  return `${item.id} · ${
                    failure
                      ? "blocked"
                      : active.has(JSON.stringify([item.context.policy, item.context.member, item.source.channel]))
                      ? "active"
                      : store.last(item.id, "detached")
                      ? "detached"
                      : "queued"
                  }${failure ? ` · ${failure.message.slice(0, 120)}` : ""}`;
                }).join("\n").slice(0, 2000)
                : "Queue is empty.",
            );
            return;
          }
          const id = source.options.getString("request", true);
          const request = requests.find((item) => item.id === id);
          if (!request) throw new Error("Request is not in your queue.");
          store.event(id, "abort_requested", { member: source.user.id });
          await Effect.runPromise(FiberMap.remove(fibers, id));
          if (
            request.source.member !== "commit" && config.agents[request.context.policy].durable &&
            store.last(id, "started")
          ) {
            const prepared = store.last<Prepared>(id, "prepared")!;
            const work: Work = {
              ...prepared,
              id,
              member: "abort",
              input: JSON.stringify({ request: id, reason: "requested by the caller" }),
              receivedAt: performance.now(),
              readyAt: performance.now(),
              stage: "request.abort",
              grantExpiresAt: Date.now() + config.limits.stopMs,
            };
            await Effect.runPromise(
              task(work, config, rpc, models, log, store).pipe(
                Effect.timeout(config.limits.lifetimeMs),
                Effect.scoped,
              ),
            );
          }
          store.event(id, "cancelled", { member: source.user.id });
          attempted.delete(id);
          await source.editReply("Request cancelled. Effects already performed are not rolled back.");
          drain();
        }).pipe(Effect.catch((error) =>
          attempt(async () => {
            const content = error instanceof Error ? error.message : String(error);
            if (source.deferred) await source.editReply(content);
            else await source.reply({ content, flags: MessageFlags.Ephemeral });
          }).pipe(Effect.orElseSucceed(() => undefined))
        ));
        submit(`queue:${source.id}`, owned);
        return;
      }
      if (command && !["agent", "reset", "commit"].includes(source.commandName)) return;
      const request = command
        ? selected.policy
          ? {
            policy: selected.policy,
            input: source.commandName === "agent" ? source.options.getString("prompt")?.trim() ?? "" : "",
            createThread: false,
          }
          : null
        : route(config, source);
      if (!request) {
        if (command) {
          void source.reply({ content: "This command is not configured here.", flags: MessageFlags.Ephemeral }).catch(
            console.error,
          );
        }
        return;
      }
      const policy = config.agents[request.policy];
      const image = command ? source.options.getAttachment("image") : undefined;
      const attachments = command
        ? image ? [image] : []
        : policy.images
        ? [...source.attachments.values()].filter((item) => item.contentType?.startsWith("image/"))
        : [];
      if (image && !policy.images) throw new Error("This agent does not accept images.");
      const values: Record<string, unknown> = {};
      if (command && source.commandName === "agent") {
        for (const option of source.options.data) {
          if (option.name !== "prompt" && option.name !== "image") values[option.name] = option.value;
        }
      }
      if (command) await source.deferReply({ flags: MessageFlags.Ephemeral });
      const id = crypto.randomUUID();
      const context = {
        application: config.identity.application,
        policy: request.policy,
        member: command ? source.user.id : source.author.id,
        channel: source.channelId,
        guild: source.guildId ?? undefined,
        message: source.id,
      };
      const session = JSON.stringify([context.application, context.policy, context.member, context.channel]);
      if (command && source.commandName === "reset") {
        sessionOptions.delete(session);
        await source.editReply("Restored ac.yaml defaults here. History and the world are unchanged.");
        return;
      }
      optionValues(policy, values);
      if (command && source.commandName === "agent" && !request.input && !image) {
        for (const name of Object.keys(values)) {
          const field = policy.parameters.find((item) => item.name === name)!;
          if (!field.path.startsWith("config.") && field.path !== "input.persist") {
            throw new Error(`${name} requires a prompt; it applies to one invocation.`);
          }
        }
        const settings = { ...sessionOptions.get(session), ...values };
        sessionOptions.set(session, settings);
        await source.editReply(
          policy.parameters.map((field) =>
            `${field.name}: ${
              Object.hasOwn(settings, field.name) ? String(settings[field.name]) : String(policy.defaults[field.name])
            }`
          ).join("\n") + "\nApplies to your next messages here · /reset restores defaults.",
        );
        return;
      }
      const overrides = optionValues(policy, { ...sessionOptions.get(session), ...values });
      let member: Admission["source"]["member"] = "call";
      let code: string | undefined;
      const opening = /^(`{3,})janet[ \t]*(?:\r?\n|$)/.exec(request.input);
      const closing = opening && new RegExp("^[ \\t]*`{" + opening[1].length + ",}[ \\t]*$", "m");
      const fenced = /^(`{3,})janet[ \t]*\r?\n([\s\S]*?)\r?\n\1[ \t]*$/.exec(request.input);
      if (fenced && !closing!.test(fenced[2])) {
        if (!fenced[2].trim()) throw new Error("The Janet block is empty.");
        member = "invoke";
        code = fenced[2];
      } else if (opening && !closing!.test(request.input.slice(opening[0].length))) {
        throw new Error("Close the standalone Janet block before sending it.");
      }
      if (command && source.commandName === "commit") member = "commit";
      if (member !== "call") {
        if (!policy.user?.members.includes(context.member)) {
          throw new Error("Direct execution is not granted to you here.");
        }
        if (attachments.length) throw new Error("Direct execution does not accept images.");
        if (member === "commit" && !policy.user.imports.git?.members.includes("commit")) {
          throw new Error("Git commit is not granted to you here.");
        }
      }
      const prompt = request.input || "Describe the attached image.";
      const input = member === "commit" && command
        ? JSON.stringify({
          paths: source.options.getString("paths", true).split(/\r?\n/),
          message: source.options.getString("message", true),
        })
        : member === "invoke"
        ? JSON.stringify({ ...overrides.input, code })
        : command
        ? invocationInput(
          policy,
          context,
          prompt,
          await loadImages(attachments, AbortSignal.timeout(config.limits.lifetimeMs)),
          overrides.input,
        )
        : prompt;
      const deployment = new Uint8Array(
        await crypto.subtle.digest(
          "SHA-256",
          new TextEncoder().encode(JSON.stringify([
            policy.directory,
            policy.program,
            policy.limits,
            policy.spawn,
            policy.discord,
            policy.images,
            policy.imports,
            [...policy.modelAccess],
            policy.config,
            policy.input,
            policy.durable,
            policy.grantField,
            policy.user,
          ])),
        ),
      ).toHex();
      const admission = store.admit({
        id,
        deployment,
        grantExpiresAt: Date.now() + config.limits.grantLifetimeMs,
        context,
        input,
        overrides,
        source: {
          command,
          member,
          preferences: { ...sessionOptions.get(session) },
          channel: source.channelId,
          parent,
          createThread: request.createThread,
          attachments: attachments.map((item) => ({
            id: item.id,
            size: item.size,
            contentType: item.contentType ?? null,
          })),
        },
      }, `${command ? "interaction" : "message"}:${config.identity.application}:${source.id}`);
      if (
        !scanned && !catchingUp && admission.id === id &&
        store.open().filter((item) => !store.last(item.id, "started")).length > config.limits.pendingRequests
      ) {
        store.event(admission.id, "rejected", { reason: "queue capacity exceeded" });
        if (command) await source.editReply("Queue capacity exceeded; request rejected.");
        return;
      }
      if (command) await source.editReply(`Queued ${admission.id}. Results are posted here.`);
      drain();
    };

    const catchUp = async () => {
      if (scanning) return;
      scanning = true;
      const full = catchingUp;
      const generation = connection;
      let complete = false;
      try {
        const channels = full
          ? new Set([...store.channels(), ...Object.keys(config.policies.channels)])
          : new Set(blocked);
        if (full) {
          for (const guild of client.guilds.cache.values()) {
            if (
              !config.policies.guilds[guild.id] && !Object.keys(config.policies.members).length &&
              !Object.keys(config.policies.channels).length
            ) {
              continue;
            }
            const wide = !!config.policies.guilds[guild.id] || Object.keys(config.policies.members).length > 0;
            const available = await guild.channels.fetch();
            const activeThreads = await guild.channels.fetchActiveThreads();
            for (const thread of activeThreads.threads.values()) {
              if (
                wide || config.policies.channels[thread.id] ||
                thread.parentId && config.policies.channels[thread.parentId]
              ) {
                channels.add(thread.id);
              }
            }
            for (const channel of available.values()) {
              if (!channel || !wide && !config.policies.channels[channel.id]) continue;
              if (!channel.permissionsFor(client.user!)?.has(["ViewChannel", "ReadMessageHistory"])) continue;
              if (channel.isTextBased()) channels.add(channel.id);
              if ("threads" in channel) {
                for (const type of ["public", "private"] as const) {
                  try {
                    const archived = await channel.threads.fetchArchived({ type, fetchAll: true });
                    for (const thread of archived.threads.values()) channels.add(thread.id);
                  } catch (error) {
                    if (
                      !(error && typeof error === "object" && "code" in error &&
                        [50001, 50013, 50024].includes(Number(error.code)))
                    ) throw error;
                  }
                }
              }
            }
          }
        }
        for (const id of channels) {
          try {
            const channel = await client.channels.fetch(id);
            if (!channel?.isTextBased() || !("messages" in channel)) {
              blocked.delete(id);
              continue;
            }
            const head = (await channel.messages.fetch({ limit: 1 })).first();
            if (!head) {
              blocked.delete(id);
              continue;
            }
            const cursor = store.cursor(id);
            if (!cursor) {
              store.advance(id, head.id);
              blocked.delete(id);
              continue;
            }
            const pending: Message[] = [];
            if (BigInt(head.id) > BigInt(cursor) && route(config, head)) pending.push(head);
            let before = head.id;
            while (BigInt(before) > BigInt(cursor)) {
              const page = await channel.messages.fetch({ before, limit: 100 });
              if (!page.size) break;
              const messages: Message[] = [...page.values()].sort((a, b) => BigInt(a.id) < BigInt(b.id) ? -1 : 1);
              for (const message of messages) {
                if (BigInt(message.id) > BigInt(cursor) && route(config, message)) pending.push(message);
              }
              before = messages[0].id;
            }
            pending.sort((a, b) => BigInt(a.id) < BigInt(b.id) ? -1 : 1);
            for (const message of pending) await receive(message, true);
            store.advance(id, head.id);
            blocked.delete(id);
          } catch (error) {
            blocked.add(id);
            const incident = crypto.randomUUID();
            await log.recordFailure(incident, {
              code: "CatchUpFailure",
              message: String(error),
              stage: `catchup.${id}`,
            });
            console.error(`[${incident}] Catch-up failed for channel ${id}`);
          }
        }
        complete = true;
      } finally {
        try {
          if (complete && client.isReady() && generation === connection) {
            while (buffered.size) {
              const pending = [...buffered.values()].sort((a, b) => BigInt(a.id) < BigInt(b.id) ? -1 : 1);
              for (const message of pending) {
                await receive(message, true);
                buffered.delete(message.id);
              }
            }
            for (
              const admission of store.open().filter((item) => !store.last(item.id, "started")).slice(
                config.limits.pendingRequests,
              )
            ) {
              store.event(admission.id, "rejected", { reason: "queue capacity exceeded" });
            }
            catchingUp = !client.isReady() || generation !== connection;
            drain();
          }
        } finally {
          scanning = false;
        }
      }
    };
    client.on(Events.MessageCreate, (message) => {
      void receive(message).catch(console.error);
    });
    client.on(Events.InteractionCreate, (interaction) => {
      if (interaction.isChatInputCommand()) {
        void receive(interaction).catch(async (error) => {
          const content = error instanceof Error ? error.message : String(error);
          if (interaction.deferred) await interaction.editReply(content.slice(0, 2000));
          else await interaction.reply({ content: content.slice(0, 2000), flags: MessageFlags.Ephemeral });
        }).catch(console.error);
      } else if (interaction.isAutocomplete() && interaction.commandName === "agent") {
        submit(
          `models:${interaction.user.id}:${interaction.channelId}`,
          Effect.tryPromise({
            try: (signal) => autocomplete(interaction, config, models, log, semaphore, signal),
            catch: (error) => error,
          }).pipe(
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.void
                : Effect.sync(() => console.error(String(Cause.squash(cause))))
            ),
          ),
        );
      }
    });
    const reconnect = () => {
      connection++;
      catchingUp = true;
      void catchUp().catch((error) => console.error(`Catch-up failed: ${error}`));
    };
    client.on(Events.ClientReady, reconnect);
    client.on(Events.ShardResume, reconnect);
    client.on(Events.ShardDisconnect, () => {
      connection++;
      catchingUp = true;
    });
    yield* Effect.addFinalizer(() => Effect.sync(() => client.removeAllListeners()));
    yield* attempt(() => client.login(options.token));
    yield* Effect.promise(async () => {
      if (client.isReady() && (catchingUp || blocked.size)) await catchUp();
    }).pipe(
      Effect.catch((error) => Effect.sync(() => console.error(`Catch-up failed: ${error}`))),
      Effect.repeat(Schedule.spaced("30 seconds")),
      Effect.forkScoped,
    );
    console.log(`Connected as ${client.user!.username}`);
    return yield* Effect.never;
  });
}

async function prepareRequest(
  admission: Admission,
  config: ConnectorConfig,
  client: Client,
  store: Store,
  signal: AbortSignal,
): Promise<Work> {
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
  ) {
    throw new Error("Saved request is no longer authorized here.");
  }
  if (admission.source.member !== "call" && !policy.user?.members.includes(admission.context.member)) {
    throw new Error("Saved user authority is no longer granted.");
  }
  let prepared = store.last<Prepared>(admission.id, "prepared");
  if (!prepared) {
    let channel = admission.source.channel;
    if (admission.source.createThread) {
      const saved = store.last<{ channel: string }>(admission.id, "thread_ready");
      if (saved) channel = saved.channel;
      else {
        const origin = await client.channels.fetch(admission.source.channel);
        if (!origin?.isTextBased() || !("messages" in origin)) throw new Error("Thread source channel is unavailable.");
        const source = await origin.messages.fetch(admission.context.message);
        if (source.hasThread) {
          const thread = await client.channels.fetch(source.id);
          if (!thread?.isThread() || thread.parentId !== admission.source.channel) {
            throw new Error("Existing message thread is unavailable.");
          }
          channel = thread.id;
        } else {
          if (store.last(admission.id, "thread_attempt")) {
            throw new Error("AMBIGUOUS thread creation: deterministic thread is unavailable; inspect before retrying.");
          }
          store.event(admission.id, "thread_attempt");
          const thread = await source.startThread({
            name: deriveThreadTitle(admission.input),
            autoArchiveDuration: 60,
            reason: "Agent Connector request",
          });
          channel = thread.id;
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
    const overrides = admission.overrides as { input: Record<string, unknown>; config: Record<string, unknown> };
    let input = admission.source.command || admission.source.member !== "call"
      ? admission.input
      : invocationInput(policy, context, admission.input, await loadImages(attachments, signal), overrides.input);
    if (policy.durable && admission.source.member !== "commit") {
      const value = JSON.parse(input);
      value.request = admission.id;
      input = JSON.stringify(value);
    }
    prepared = {
      deployment: admission.deployment,
      invocation: admission.source.member,
      context,
      input,
      override: overrides.config,
      grant: {
        policy: context.policy,
        memberId: context.member,
        channelId: channel,
        guildId: context.guild,
        parentChannelId: admission.source.createThread ? admission.source.channel : admission.source.parent,
        messageId: admission.source.command ? undefined : context.message,
        messageChannelId: admission.source.command ? undefined : admission.source.channel,
      },
    };
    store.event(admission.id, "prepared", prepared);
  }
  const channel = await client.channels.fetch(prepared.context.channel);
  if (!channel?.isSendable()) throw new Error("Saved output channel is unavailable.");
  const attached = store.last<{ run: number; branch: number }>(admission.id, "attached");
  const started = store.last(admission.id, "started");
  if (
    started && (admission.source.member === "commit" || !policy.durable || JSON.parse(prepared.input).persist === false)
  ) {
    throw new Error("AMBIGUOUS / UNTRUSTED: interrupted nonpersistent execution cannot be replayed.");
  }
  return {
    ...prepared,
    id: admission.id,
    receivedAt: performance.now(),
    readyAt: performance.now(),
    stage: "request.ready",
    target: channel,
    typingChannel: channel,
    branch: attached?.branch,
    run: attached?.run,
    grantExpiresAt: admission.grantExpiresAt,
  };
}

async function autocomplete(
  interaction: AutocompleteInteraction,
  config: ConnectorConfig,
  models: ModelProxy | undefined,
  log: OperatorLog,
  semaphore: Semaphore.Semaphore,
  signal: AbortSignal,
): Promise<void> {
  const parent = interaction.channel?.isThread() ? interaction.channel.parentId ?? undefined : undefined;
  const selected = selectPolicy(
    config,
    interaction.user.id,
    interaction.channelId,
    parent,
    interaction.guildId ?? undefined,
  );
  const focused = interaction.options.getFocused(true);
  if (!selected.policy) {
    await interaction.respond([]);
    return;
  }
  const policy = config.agents[selected.policy];
  const field = policy.parameters.find((item) => item.name === focused.name);
  if (!field?.autocomplete) throw new Error("autocomplete option is not enabled");
  if (policy.modelAccess.size && !models) throw new Error("model proxy is unavailable");
  const grant = policy.modelAccess.size ? models!.grant(policy.modelAccess, config.limits.grantLifetimeMs) : undefined;
  try {
    const context: InvocationContext = {
      application: config.identity.application,
      policy: selected.policy,
      member: interaction.user.id,
      channel: interaction.channelId,
      guild: interaction.guildId ?? undefined,
      message: interaction.id,
    };
    const catalog = await Effect.runPromise(
      modelCatalog(policy, context, field.autocomplete, config.limits.stopMs, grant?.config).pipe(
        semaphore.withPermits(1),
        Effect.timeout("2 seconds"),
      ),
      { signal },
    );
    const query = String(focused.value).toLowerCase();
    const matches = catalog.filter((model) => `${model.ref} ${model.name}`.toLowerCase().includes(query)).slice(0, 25);
    if (matches.some((model) => model.ref.length > 100)) {
      throw new Error("model reference exceeds Discord autocomplete's limit");
    }
    await interaction.respond(matches.map((model) => ({ name: model.ref, value: model.ref })));
  } catch (error) {
    if (!signal.aborted) {
      const id = crypto.randomUUID();
      await log.recordFailure(id, {
        code: "AutocompleteFailure",
        message: String(error),
        policy: selected.policy,
        stage: "models.catalog",
      });
    }
    await interaction.respond([]);
  } finally {
    grant?.revoke();
  }
}

function task(
  work: Work,
  config: ConnectorConfig,
  rpc: DiscordRpcServer,
  models: ModelProxy | undefined,
  log: OperatorLog,
  store: Store,
) {
  return Effect.gen(function* () {
    const stageTimings: Array<RequestProfile["stageTimings"][number]> = [];
    const profile: { -readonly [K in keyof RequestProfile]: RequestProfile[K] } = {
      readyMs: work.readyAt - work.receivedAt,
      activeMs: performance.now() - work.receivedAt,
      totalMs: 0,
      stageTimings,
      droppedStages: 0,
    };
    if (config.profiling) {
      yield* Effect.addFinalizer(() =>
        Effect.promise(() =>
          log.recordProfile(work.id, { ...profile, totalMs: performance.now() - work.receivedAt }).catch(console.error)
        )
      );
    }
    const policy = config.agents[work.context.policy];
    if (work.invocation !== "call" && !policy.user?.members.includes(work.context.member)) {
      return yield* Effect.fail(new Error("Saved user authority is no longer granted."));
    }
    const deployment = new Uint8Array(
      yield* Effect.promise(() =>
        crypto.subtle.digest(
          "SHA-256",
          new TextEncoder().encode(JSON.stringify([
            policy.directory,
            policy.program,
            policy.limits,
            policy.spawn,
            policy.discord,
            policy.images,
            policy.imports,
            [...policy.modelAccess],
            policy.config,
            policy.input,
            policy.durable,
            policy.grantField,
            policy.user,
          ])),
        )
      ),
    ).toHex();
    if (deployment !== work.deployment) {
      return yield* Effect.fail(
        new Error("Saved agent deployment changed; inspect the original request before recovery."),
      );
    }
    const remainingGrantMs = work.grantExpiresAt - Date.now();
    if (remainingGrantMs <= 0) return yield* Effect.fail(new Error("Request service lifetime expired"));
    const discord = policy.discord ? rpc.grant(work.grant, work.id, remainingGrantMs) : undefined;
    if (policy.modelAccess.size && !models) return yield* Effect.fail(new Error("model proxy is unavailable"));
    const gateway = policy.modelAccess.size ? models!.grant(policy.modelAccess, remainingGrantMs) : undefined;
    const agent = {
      agent: policy,
      context: work.context,
      input: work.input,
      override: work.override,
      discord,
      modelGateway: gateway?.config,
      stopMs: config.limits.stopMs,
      view: work.invocation === "call" ? "agent" as const : "user" as const,
    };
    if (work.member === "abort") {
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          discord?.revoke();
          gateway?.revoke();
        })
      );
      yield* Stream.runForEach(runAgent({ ...agent, member: work.member }), () => Effect.void);
      return;
    }
    const destination = work.target;
    const typingChannel = work.typingChannel;
    if (!destination || !typingChannel) return yield* Effect.fail(new Error("Request has no output channel"));
    yield* attempt(() => typingChannel.sendTyping()).pipe(
      Effect.repeat(Schedule.spaced("8 seconds")),
      Effect.catch(() => Effect.void),
      Effect.forkScoped,
    );
    const counts = new Map<string, number>();
    let observing = true;
    let delivery: Promise<unknown> = Promise.resolve();
    yield* Effect.addFinalizer(() => {
      observing = false;
      return attempt(() => delivery).pipe(Effect.ignore);
    });
    const target: RenderTarget = {
      send: async (message, event) => {
        if (!observing) throw new Error("Observer detached before delivery");
        const anchor = event === undefined ? "plain" : String(event);
        const count = (counts.get(anchor) ?? 0) + 1;
        counts.set(anchor, count);
        const key = `${anchor}:${count}`;
        const receipt = store.facts<{ key: string; message: string }>(work.id, "delivery_ack").find((item) =>
          item.key === key
        );
        if (receipt) return receipt;
        if (
          store.facts<{ key: string }>(work.id, "delivery_attempt").some((item) => item.key === key)
        ) throw new Error(`AMBIGUOUS delivery ${key}: send may have succeeded; refusing automatic resend.`);
        store.event(work.id, "delivery_attempt", {
          key,
          event,
          content: message.content,
          channel: work.context.channel,
        });
        profile.firstSendStartedMs ??= performance.now() - work.receivedAt;
        const sent = await destination.send(message);
        profile.firstSendCompletedMs ??= performance.now() - work.receivedAt;
        if (!sent || typeof sent !== "object" || !("id" in sent) || typeof sent.id !== "string") {
          throw new Error("Discord delivery has no message ID");
        }
        store.event(work.id, "delivery_ack", { key, message: sent.id });
        return sent;
      },
    };
    const renderer = new DiscordRenderer(
      target,
      config.limits.outputMessages,
      policy.durable && work.invocation !== "commit",
    );
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let terminal: string | undefined;
    let traceback: string | undefined;
    if (work.run && work.branch) {
      let after = 0;
      let more = true;
      while (more) {
        yield* Stream.runForEach(
          runAgent({ ...agent, member: "events", input: JSON.stringify({ run: work.run, after }) }),
          (event) =>
            event.type !== "result" ? Effect.void : attempt(async () => {
              const page = JSON.parse(decoder.decode(event.output)) as {
                events: unknown[];
                after: number;
                more: boolean;
              };
              if (
                !Array.isArray(page.events) || !Number.isSafeInteger(page.after) || page.after < after ||
                typeof page.more !== "boolean" || page.more && page.after === after
              ) throw new Error("invalid committed event page");
              for (const record of page.events) {
                delivery = renderer.event(JSON.stringify(record));
                await delivery;
              }
              after = page.after;
              more = page.more;
            }),
        );
      }
    }
    if (work.invocation !== "commit" && policy.durable && store.last(work.id, "started")) {
      yield* Stream.runForEach(
        runAgent({ ...agent, member: "pending", input: "" }),
        (event) =>
          event.type !== "result" ? Effect.void : Effect.try({
            try: () => {
              const jobs = JSON.parse(decoder.decode(event.output));
              if (!Array.isArray(jobs)) throw new Error("invalid pending work");
              for (const job of jobs) {
                if (job.request !== work.id) continue;
                if (
                  !Number.isSafeInteger(job.job) || !Number.isFinite(job.run_expires) || typeof job.state !== "string"
                ) {
                  throw new Error("invalid pending work metadata");
                }
                if (["failed", "uncertain", "cancelled"].includes(job.state) || job.run_expires * 1000 <= Date.now()) {
                  throw new Error(`Job #${job.job} is ${job.state}; inspect receipts before deliberate recovery.`);
                }
              }
            },
            catch: (error) => error,
          }),
      );
    }
    store.event(work.id, "started");
    yield* Effect.promise(() => log.record(work.id, "request.started"));
    yield* Stream.runForEach(
      runAgent({
        ...agent,
        member: work.invocation,
        input: work.input,
      }).pipe(Stream.mapError((error: Error) => Object.assign(error, { detail: traceback }))),
      (event) => {
        if (event.type === "log") {
          if (event.stage.endsWith(".begin") || event.stage.endsWith(".end")) {
            work.stage = event.stage.slice(0, event.stage.lastIndexOf("."));
          }
          if (config.profiling) {
            if (stageTimings.length < 256) {
              stageTimings.push({
                stage: event.stage,
                receivedMs: performance.now() - work.receivedAt,
              });
            } else profile.droppedStages++;
          }
          return Effect.void;
        }
        if (event.type === "traceback") {
          traceback = event.message;
          return Effect.void;
        }
        let text: string;
        if (event.type === "append") text = decoder.decode(event.output, { stream: true });
        else {
          decoder.decode();
          text = decoder.decode(event.output);
        }
        if (policy.durable && work.invocation !== "commit" && event.type !== "result") {
          if (event.type !== "emit") return Effect.fail(new Error("JSON agent events must use emit frames"));
          const frame = decodeEvent(JSON.parse(text));
          if (frame.type === "start" && frame.root && frame.persist) {
            work.branch = frame.branch;
            work.run = frame.run;
            store.event(work.id, "attached", { run: frame.run, branch: frame.branch });
          }
          if (frame.type === "delta") {
            if (frame.channel === "content" && frame.branch === work.branch) {
              profile.firstOutputReceivedMs ??= performance.now() - work.receivedAt;
            }
            return Effect.void;
          }
          delivery = renderer.event(text);
          return attempt(() => delivery).pipe(Effect.asVoid);
        } else if (event.type === "append") renderer.append(text);
        else if (event.type === "result") terminal = text;
        else renderer.write(text);
        return Effect.void;
      },
    );
    const result = terminal;
    if (result === undefined) return yield* Effect.fail(new Error("agent has no terminal result"));
    delivery = renderer.result(result);
    yield* attempt(() => delivery);
    store.event(work.id, "delivered");
    yield* Effect.promise(() => log.record(work.id, "request.completed"));
  });
}
