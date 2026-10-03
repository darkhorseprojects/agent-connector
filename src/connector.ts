import {
  type Attachment,
  type AutocompleteInteraction,
  type ChatInputCommandInteraction,
  Client,
  Events,
  GatewayIntentBits,
  type Message,
  Partials,
  type SendableChannels,
  type TextBasedChannel,
} from "discord.js";
import { ByteSliceStream } from "@std/streams/byte-slice-stream";
import { Cause, Effect, FiberMap, Schedule, Semaphore, Stream } from "effect";
import { modelCatalog, runAgent } from "./agent.ts";
import { type ConnectorConfig, type InvocationContext, invocationInput, optionValues } from "./config.ts";
import { deriveThreadTitle } from "./discord/format.ts";
import { DiscordRenderer, type RenderTarget } from "./discord/renderer.ts";
import { type DiscordContext, type DiscordRest, DiscordRpcServer } from "./discord/rpc.ts";
import { OperatorLog, type RequestProfile } from "./diagnostics.ts";
import { ModelProxy } from "./model/proxy.ts";
import { route, type RoutedRequest, selectPolicy } from "./route.ts";

const attempt = <A>(work: () => Promise<A>) => Effect.tryPromise({ try: work, catch: (error) => error });
const IMAGE_BYTES = 4 * 1024 * 1024;
const IMAGE_COUNT = 4;

async function loadImages(
  attachments: readonly Attachment[],
  signal: AbortSignal,
): Promise<{ type: string; data: string }[]> {
  if (!attachments.length) return [];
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
    const response = await fetch(url, { redirect: "error", signal });
    if (!response.ok || !response.body) throw new Error("image download failed");
    const data = new Uint8Array(
      await new Response(response.body.pipeThrough(new ByteSliceStream(0, attachment.size))).arrayBuffer(),
    );
    total += data.length;
    if (data.length !== attachment.size) throw new Error("image length does not match declared size");
    if (
      type === "image/png" && data.subarray(0, 8).toHex() !== "89504e470d0a1a0a" ||
      type === "image/jpeg" && (data[0] !== 0xff || data[1] !== 0xd8 || data[2] !== 0xff) ||
      type === "image/webp" && (new TextDecoder().decode(data.slice(0, 4)) !== "RIFF" ||
          new TextDecoder().decode(data.slice(8, 12)) !== "WEBP")
    ) throw new Error("image attachment signature is invalid");
    images.push({ type, data: data.toBase64() });
  }
  return images;
}
type Work = {
  id: string;
  receivedAt: number;
  readyAt: number;
  input: string;
  override: Readonly<Record<string, unknown>>;
  context: InvocationContext;
  grant: DiscordContext;
  target: RenderTarget;
  typingChannel?: SendableChannels;
  stage: string;
  branch?: number;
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
  const summary = code === "LuaFailure"
    ? "The agent could not complete this request."
    : code === "TimeoutError"
    ? "The request timed out."
    : "Request failed.";
  await target.send({ content: `${summary} Incident: ${id}`, allowedMentions: { parse: [] } })
    .catch(() => console.error(`[${id}] Incident delivery failed`));
}

export function runConnector(options: { token: string; config: ConnectorConfig }) {
  return Effect.gen(function* () {
    const client = yield* Effect.acquireRelease(
      Effect.sync(() =>
        new Client({
          intents: GatewayIntentBits.Guilds | GatewayIntentBits.GuildMessages |
            GatewayIntentBits.DirectMessages | GatewayIntentBits.MessageContent,
          partials: [Partials.Channel],
        })
      ),
      (client) => Effect.sync(() => client.destroy()),
    );
    const rpc = yield* Effect.acquireRelease(
      Effect.sync(() => new DiscordRpcServer(client.rest as unknown as DiscordRest, options.config.limits.rpcBytes)),
      (rpc) => Effect.promise(() => rpc.close()),
    );
    const models = Object.values(options.config.policies).some((policy) => policy.modelAccess.size)
      ? yield* Effect.acquireRelease(
        Effect.sync(() => new ModelProxy()),
        (models) => Effect.promise(() => models.close()),
      )
      : undefined;
    const log = new OperatorLog();
    yield* Effect.promise(() => log.record("connector", "connector.started"));
    const fibers = yield* FiberMap.make<string>();
    const submit = yield* FiberMap.runtime(fibers)<never>();
    const semaphore = Semaphore.makeUnsafe(options.config.concurrency);
    const receive = (source: Message | ChatInputCommandInteraction) => {
      const receivedAt = performance.now();
      const command = "commandName" in source;
      let request: RoutedRequest | null;
      if (command) {
        if (source.commandName !== "agent") return;
        const parent = source.channel?.isThread() ? source.channel.parentId ?? undefined : undefined;
        const selected = selectPolicy(
          options.config,
          source.user.id,
          source.channelId,
          parent,
          source.guildId ?? undefined,
        );
        if (!selected.policy || !source.channel || source.options.getSubcommand() !== selected.policy) {
          void source.reply({ content: "This command is not configured here.", ephemeral: true })
            .catch(async (error) => {
              const id = crypto.randomUUID();
              await log.recordFailure(id, {
                code: error instanceof Error ? error.name : "UnknownFailure",
                message: error instanceof Error ? error.message : String(error),
                stage: "interaction.prepare",
              }).catch(() => console.error(`[${id}] Operator log write failed`));
              console.error(`[${id}] Discord command handling failed`);
            });
          return;
        }
        request = {
          policy: selected.policy,
          input: source.options.getString("prompt")?.trim() ?? "",
          createThread: false,
        };
      } else request = route(options.config, source);
      if (!request) return;
      const id = crypto.randomUUID();
      const target: RenderTarget = command
        ? {
          send: async (message) => {
            if (!source.deferred && !source.replied) return await source.reply(message);
            if (!source.replied) return await source.editReply(message);
            return await source.followUp(message);
          },
        }
        : source.channel as unknown as RenderTarget;
      const key = JSON.stringify([
        request.policy,
        command ? source.user.id : source.author.id,
        request.createThread ? source.id : source.channelId,
      ]);
      if (!FiberMap.hasUnsafe(fibers, key) && [...fibers].length >= options.config.limits.pendingRequests) {
        void target.send({ content: "Agent queue is full. Try again later.", allowedMentions: { parse: [] } })
          .catch(() => console.error(`[${id}] Queue notice delivery failed`));
        return;
      }
      let work: Work | undefined;
      const owned = Effect.tryPromise({
        try: (signal) => prepareRequest(source, request, options.config, target, id, receivedAt, signal),
        catch: (error) => error,
      }).pipe(
        Effect.flatMap((prepared) => {
          work = prepared;
          return prepared ? semaphore.withPermits(1)(task(prepared, options.config, rpc, models, log)) : Effect.void;
        }),
        Effect.timeout(options.config.limits.lifetimeMs),
        Effect.scoped,
        Effect.matchCauseEffect({
          onFailure: (cause) => {
            if (Cause.hasInterruptsOnly(cause)) return Effect.void;
            return attempt(() =>
              reportIncident(
                work?.target ?? target,
                id,
                Cause.squash(cause),
                log,
                work ??
                  { stage: command ? "interaction.prepare" : "message.prepare", context: { policy: request.policy } },
              )
            ).pipe(Effect.orElseSucceed(() => undefined));
          },
          onSuccess: () => Effect.void,
        }),
      );
      submit(key, owned);
    };
    client.on(Events.MessageCreate, receive);
    client.on(Events.InteractionCreate, (interaction) => {
      if (interaction.isChatInputCommand()) receive(interaction);
      else if (interaction.isAutocomplete() && interaction.commandName === "agent") {
        const key = JSON.stringify(["models", interaction.user.id, interaction.channelId]);
        if (!FiberMap.hasUnsafe(fibers, key) && [...fibers].length >= options.config.limits.pendingRequests) {
          void interaction.respond([]).catch(() => console.error("Autocomplete admission reply failed"));
          return;
        }
        submit(
          key,
          Effect.tryPromise({
            try: (signal) => autocomplete(interaction, options.config, models, log, semaphore, signal),
            catch: (error) => error,
          }).pipe(
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.void
                : Effect.sync(() => console.error(`Autocomplete failed: ${String(Cause.squash(cause))}`))
            ),
          ),
        );
      }
    });
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        client.removeAllListeners(Events.MessageCreate);
        client.removeAllListeners(Events.InteractionCreate);
      })
    );
    yield* attempt(() => client.login(options.token));
    console.log(`Connected as ${client.user!.username}`);
    return yield* Effect.never;
  });
}

async function prepareRequest(
  source: Message | ChatInputCommandInteraction,
  request: RoutedRequest,
  config: ConnectorConfig,
  reply: RenderTarget,
  id: string,
  receivedAt: number,
  signal: AbortSignal,
): Promise<Work | undefined> {
  signal.throwIfAborted();
  const command = "commandName" in source;
  const policy = config.policies[request.policy];
  let channel: TextBasedChannel | null = source.channel;
  let attachments: Attachment[];
  const values: Record<string, unknown> = {};
  if (command) {
    const image = source.options.getAttachment("image");
    if (image && !policy.images || !request.input && !image) {
      await source.reply({
        content: image ? "This policy does not accept images." : "Prompt cannot be empty.",
        ephemeral: true,
      });
      return undefined;
    }
    attachments = image ? [image] : [];
    for (const field of policy.parameters) {
      const method =
        ({ string: "getString", boolean: "getBoolean", integer: "getInteger", number: "getNumber" } as const)[
          field.type
        ];
      const value = source.options[method](field.name);
      if (value !== null) values[field.name] = value;
    }
    await source.deferReply();
  } else {
    if (request.createThread) {
      if (!source.inGuild() || !source.channel.isSendable()) throw new Error("Discord message cannot start a thread");
      channel = await source.startThread({
        name: deriveThreadTitle(request.input),
        autoArchiveDuration: 60,
        reason: "Agent Connector request",
      });
    }
    if (!channel?.isSendable()) return undefined;
    attachments = policy.images
      ? [...source.attachments.values()].filter((attachment) => attachment.contentType?.startsWith("image/"))
      : [];
  }
  signal.throwIfAborted();
  const context: InvocationContext = {
    application: config.identity.application,
    policy: request.policy,
    member: command ? source.user.id : source.author.id,
    channel: channel!.id,
    guild: source.guildId ?? undefined,
    message: source.id,
  };
  const overrides = optionValues(policy, values);
  const images = await loadImages(attachments, signal);
  return {
    id,
    receivedAt,
    readyAt: performance.now(),
    stage: "request.ready",
    context,
    input: invocationInput(policy, context, request.input || "Describe the attached image.", images, overrides.input),
    override: overrides.config,
    grant: {
      policy: context.policy,
      memberId: context.member,
      channelId: context.channel,
      guildId: context.guild,
      parentChannelId: channel?.isThread() ? channel.parentId ?? undefined : undefined,
      messageId: command ? undefined : source.id,
      messageChannelId: command ? undefined : source.channelId,
    },
    target: command ? reply : channel as unknown as RenderTarget,
    typingChannel: channel as SendableChannels,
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
  const channel = interaction.channel;
  const parent = channel?.isThread() ? channel.parentId ?? undefined : undefined;
  const selected = selectPolicy(
    config,
    interaction.user.id,
    interaction.channelId,
    parent,
    interaction.guildId ?? undefined,
  );
  const focused = interaction.options.getFocused(true);
  if (!selected.policy || interaction.options.getSubcommand() !== selected.policy) {
    await interaction.respond([]);
    return;
  }
  const policy = config.policies[selected.policy];
  const field = policy.parameters.find((field) => field.name === focused.name);
  if (!field?.autocomplete) throw new Error("autocomplete option is not enabled");
  if (policy.modelAccess.size && !models) throw new Error("model proxy is unavailable");
  const grant = policy.modelAccess.size ? models!.grant(policy.modelAccess) : undefined;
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
      modelCatalog(policy, context, field.autocomplete, grant?.config).pipe(
        semaphore.withPermits(1),
        Effect.timeout("2 seconds"),
      ),
      { signal },
    );
    const query = String(focused.value).toLowerCase();
    const matches = catalog.filter((model) => `${model.ref} ${model.name}`.toLowerCase().includes(query)).slice(0, 25);
    if (matches.some((model) => model.ref.length > 100)) {
      throw new Error("model reference exceeds Discord autocomplete's 100-character limit");
    }
    await interaction.respond(matches.map((model) => ({ name: model.ref, value: model.ref })));
  } catch (error) {
    if (!signal.aborted) {
      const id = crypto.randomUUID();
      await log.recordFailure(id, {
        code: "AutocompleteFailure",
        message: error instanceof Error ? error.message : String(error),
        policy: selected.policy,
        stage: "models.catalog",
      }).catch(() => console.error(`[${id}] Operator log write failed`));
      console.error(`[${id}] Autocomplete failed. Inspect with: agc incident ${id}`);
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
) {
  return Effect.gen(function* () {
    const activeAt = performance.now();
    const observations: Array<RequestProfile["observations"][number]> = [];
    const profile: { -readonly [K in keyof RequestProfile]: RequestProfile[K] } = {
      readyMs: work.readyAt - work.receivedAt,
      activeMs: activeAt - work.receivedAt,
      totalMs: 0,
      observations,
      droppedStages: 0,
    };
    if (config.profiling) {
      yield* Effect.addFinalizer(() =>
        Effect.promise(() =>
          log.recordProfile(work.id, { ...profile, totalMs: performance.now() - work.receivedAt })
            .catch(() => console.error(`[${work.id}] Profile write failed`))
        )
      );
    }
    const policy = config.policies[work.context.policy];
    const grant = policy.discord
      ? yield* Effect.acquireRelease(
        Effect.sync(() => rpc.grant(work.grant)),
        (grant) => Effect.sync(() => grant.revoke()),
      )
      : undefined;
    const modelGrants: Record<string, { origin: string; token: string }> = Object.create(null);
    for (const name of new Set([work.context.policy, ...Object.values(policy.imports).map((item) => item.policy)])) {
      const access = config.policies[name].modelAccess;
      if (!access.size) continue;
      if (!models) return yield* Effect.fail(new Error("model proxy is unavailable"));
      const grant = yield* Effect.acquireRelease(
        Effect.sync(() => models.grant(access)),
        (grant) => Effect.sync(() => grant.revoke()),
      );
      modelGrants[name] = grant.config;
    }
    const target: RenderTarget = config.profiling
      ? {
        send: async (options) => {
          profile.firstSendStartedMs ??= performance.now() - work.receivedAt;
          const message = await work.target.send(options);
          profile.firstSendCompletedMs ??= performance.now() - work.receivedAt;
          return message;
        },
      }
      : work.target;
    if (work.typingChannel) {
      const channel = work.typingChannel;
      yield* attempt(() => channel.sendTyping()).pipe(
        Effect.repeat(Schedule.spaced("8 seconds")),
        Effect.catch(() =>
          Effect.promise(() =>
            log.record(work.id, "typing.failed")
              .catch(() => console.error(`[${work.id}] Typing diagnostic write failed`))
          )
        ),
        Effect.forkScoped,
      );
    }
    const renderer = new DiscordRenderer(target, config.limits.outputMessages, policy.input !== undefined);
    const decoder = new TextDecoder("utf-8", { fatal: true });
    const started = performance.now();
    yield* Effect.promise(() => log.record(work.id, "request.started"));
    const execution = runAgent({
      policy,
      policies: config.policies,
      context: work.context,
      input: work.input,
      override: work.override,
      discord: grant,
      modelGateways: modelGrants,
      profile: config.profiling,
    }).pipe(
      Stream.runForEach((event) => {
        if (event.type === "log") {
          if (event.stage.endsWith(".begin") || event.stage.endsWith(".end")) {
            work.stage = event.stage.slice(0, event.stage.lastIndexOf("."));
          }
          if (!config.profiling) return Effect.void;
          const received = performance.now();
          if (event.atUs === undefined) return Effect.fail(new Error("profile timestamp is unavailable"));
          if (observations.length < 256) {
            observations.push({ stage: event.stage, childUs: event.atUs, receivedMs: received - work.receivedAt });
          } else profile.droppedStages++;
          return Effect.void;
        }
        if (
          config.profiling && !policy.input && (event.type === "append" || event.type === "emit") &&
          event.output.length > 0
        ) {
          profile.firstOutputReceivedMs ??= performance.now() - work.receivedAt;
        }
        return attempt(async () => {
          let text: string;
          if (event.type === "append") text = decoder.decode(event.output, { stream: true });
          else {
            decoder.decode();
            text = decoder.decode(event.output);
          }
          if (policy.input && event.type !== "result") {
            if (event.type !== "emit") throw new Error("JSON agent events must use emit frames");
            const frame = await renderer.event(text);
            if (frame.type === "start" && frame.root) work.branch = frame.branch;
            if (frame.type === "tool_result" && frame.ok === false) {
              await log.recordFailure(work.id, {
                code: "ToolFailure",
                message: frame.text.split("\n").slice(0, 2).join(" "),
                detail: frame.text,
                policy: work.context.policy,
                stage: `tool.${frame.call}`,
              });
            }
            if (
              config.profiling && frame.type === "delta" && frame.channel === "content" &&
              frame.branch === work.branch
            ) {
              profile.firstOutputReceivedMs ??= performance.now() - work.receivedAt;
            }
          } else if (event.type === "append") {
            renderer.append(text);
          } else if (event.type === "result") await renderer.result(text);
          else renderer.write(text);
        });
      }),
    );
    yield* execution;
    yield* Effect.promise(() => log.record(work.id, "request.completed", performance.now() - started));
  });
}
