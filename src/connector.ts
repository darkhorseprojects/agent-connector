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
import { Effect, FiberMap, Semaphore, Stream } from "effect";
import { modelCatalog, runAgent } from "./agent.ts";
import { type ConnectorConfig, type InvocationContext, invocationInput } from "./config.ts";
import { deriveThreadTitle } from "./discord/format.ts";
import { DiscordRenderer, type RenderTarget } from "./discord/renderer.ts";
import { type DiscordContext, type DiscordRest, DiscordRpcServer } from "./discord/rpc.ts";
import { OperatorLog } from "./diagnostics.ts";
import { ModelProxy } from "./model/proxy.ts";
import { route, type RoutedRequest, selectPolicy } from "./route.ts";

const attempt = <A>(work: () => Promise<A>) => Effect.tryPromise({ try: work, catch: (error) => error });
const IMAGE_BYTES = 4 * 1024 * 1024;
const IMAGE_COUNT = 4;

async function loadImages(attachments: readonly Attachment[]): Promise<{ type: string; data: string }[]> {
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
    const response = await fetch(url, { redirect: "error" });
    if (!response.ok || !response.body) throw new Error("image download failed");
    const bytes = new Uint8Array(attachment.size);
    let length = 0;
    for await (const chunk of response.body) {
      total += chunk.length;
      if (total > IMAGE_BYTES || length + chunk.length > bytes.length) throw new Error("images exceed declared size");
      bytes.set(chunk, length);
      length += chunk.length;
    }
    const data = bytes.subarray(0, length);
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
  work?: Work,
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
    const submit = yield* FiberMap.runtimePromise(fibers)<never>();
    const semaphore = Semaphore.makeUnsafe(options.config.concurrency);
    let preparing = 0;

    const enqueue = (work: Work) => {
      const key = JSON.stringify([work.context.policy, work.context.member, work.context.channel]);
      const pending = options.config.limits.pendingRequests;
      if (!FiberMap.hasUnsafe(fibers, key) && [...fibers].length + preparing >= pending) {
        void work.target.send({ content: "Agent queue is full. Try again later.", allowedMentions: { parse: [] } });
        return;
      }
      const owned = semaphore.withPermits(1)(task(work, options.config, rpc, models, log)).pipe(
        Effect.scoped,
        Effect.matchEffect({
          onFailure: (error) =>
            attempt(() => reportIncident(work.target, work.id, error, log, work)).pipe(
              Effect.orElseSucceed(() => undefined),
            ),
          onSuccess: () => Effect.void,
        }),
      );
      void submit(key, owned).catch(() => console.error("Discord request handling failed"));
    };

    const receiveMessage = (message: Message) => {
      const receivedAt = performance.now();
      const request = route(options.config, message);
      if (!request) return;
      const key = JSON.stringify([request.policy, message.author.id, message.channelId]);
      const reserve = request.createThread || !FiberMap.hasUnsafe(fibers, key);
      if (reserve && [...fibers].length + preparing >= options.config.limits.pendingRequests) {
        if (message.channel.isSendable()) {
          void message.channel.send({
            content: "Agent queue is full. Try again later.",
            allowedMentions: { parse: [] },
          });
        }
        return;
      }
      if (reserve) preparing++;
      const id = crypto.randomUUID();
      void messageWork(message, request, options.config, id, receivedAt).then((work) => {
        if (reserve) preparing--;
        if (work) enqueue(work);
      }, (error) => {
        if (reserve) preparing--;
        return reportIncident(message.channel as unknown as RenderTarget, id, error, log);
      });
    };
    const receiveInteraction = (interaction: ChatInputCommandInteraction) => {
      const receivedAt = performance.now();
      if (interaction.commandName !== "agent") return;
      const id = crypto.randomUUID();
      void interactionWork(interaction, options.config, id, receivedAt).then((work) => {
        if (work) enqueue(work);
      }).catch((error) => {
        void log.recordFailure(id, {
          code: error instanceof Error ? error.name : "UnknownFailure",
          message: error instanceof Error ? error.message : String(error),
          stage: "interaction.prepare",
        });
        console.error(`[${id}] Discord command handling failed`);
      });
    };
    client.on(Events.MessageCreate, receiveMessage);
    client.on(Events.InteractionCreate, (interaction) => {
      if (interaction.isChatInputCommand()) receiveInteraction(interaction);
      else if (interaction.isAutocomplete() && interaction.commandName === "agent") {
        void autocomplete(interaction, options.config, models, log).catch((error) =>
          console.error(`Autocomplete failed: ${String(error)}`)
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

async function messageWork(
  message: Message,
  request: RoutedRequest,
  config: ConnectorConfig,
  id: string,
  receivedAt: number,
): Promise<Work | undefined> {
  let target: TextBasedChannel = message.channel;
  if (request.createThread) {
    if (!message.inGuild() || !message.channel.isSendable()) throw new Error("Discord message cannot start a thread");
    target = await message.startThread({
      name: deriveThreadTitle(request.input),
      autoArchiveDuration: 60,
      reason: "Agent Connector request",
    });
  }
  if (!target.isSendable()) return undefined;
  const context: InvocationContext = {
    application: config.identity.application,
    policy: request.policy,
    member: message.author.id,
    channel: target.id,
    guild: message.guildId ?? undefined,
    message: message.id,
  };
  return {
    id,
    receivedAt,
    readyAt: performance.now(),
    input: invocationInput(
      config.policies[request.policy],
      context,
      request.input || "Describe the attached image.",
      config.policies[request.policy].images
        ? await loadImages(
          [...message.attachments.values()].filter((attachment) => attachment.contentType?.startsWith("image/")),
        )
        : [],
      {},
    ),
    override: {},
    stage: "request.ready",
    context,
    grant: {
      policy: context.policy,
      memberId: context.member,
      messageId: context.message,
      messageChannelId: message.channelId,
      channelId: context.channel,
      parentChannelId: target.isThread() ? target.parentId ?? undefined : undefined,
      guildId: context.guild,
    },
    target: target as unknown as RenderTarget,
    typingChannel: target,
  };
}

async function interactionWork(
  interaction: ChatInputCommandInteraction,
  config: ConnectorConfig,
  id: string,
  receivedAt: number,
): Promise<Work | undefined> {
  const channel = interaction.channel;
  const member = interaction.user.id;
  const parent = channel?.isThread() ? channel.parentId ?? undefined : undefined;
  const selected = selectPolicy(config, member, interaction.channelId, parent, interaction.guildId ?? undefined);
  if (!selected.policy || !channel || interaction.options.getSubcommand() !== selected.policy) {
    await interaction.reply({ content: "This command is not configured here.", ephemeral: true });
    return undefined;
  }
  const input = interaction.options.getString("prompt")?.trim() ?? "";
  const image = interaction.options.getAttachment("image");
  if (image && !config.policies[selected.policy].images) {
    await interaction.reply({ content: "This policy does not accept images.", ephemeral: true });
    return undefined;
  }
  if (!input && !image) {
    await interaction.reply({ content: "Prompt cannot be empty.", ephemeral: true });
    return undefined;
  }
  const override: Record<string, unknown> = {};
  for (const field of config.policies[selected.policy].parameters) {
    const value = field.type === "string"
      ? interaction.options.getString(field.name)
      : field.type === "boolean"
      ? interaction.options.getBoolean(field.name)
      : field.type === "integer"
      ? interaction.options.getInteger(field.name)
      : interaction.options.getNumber(field.name);
    if (value !== null) override[field.name] = value;
  }
  await interaction.deferReply();
  let initial = true;
  const target: RenderTarget = {
    send: async (message) => {
      if (initial) {
        initial = false;
        return await interaction.editReply(message);
      }
      return await interaction.followUp(message);
    },
  };
  const context: InvocationContext = {
    application: config.identity.application,
    policy: selected.policy,
    member,
    channel: interaction.channelId,
    guild: interaction.guildId ?? undefined,
    message: interaction.id,
  };
  return {
    id,
    receivedAt,
    readyAt: performance.now(),
    input: invocationInput(
      config.policies[selected.policy],
      context,
      input || "Describe the attached image.",
      await loadImages(image ? [image] : []),
      override,
    ),
    override,
    stage: "request.ready",
    context,
    grant: {
      policy: context.policy,
      memberId: context.member,
      channelId: context.channel,
      parentChannelId: parent,
      guildId: context.guild,
    },
    target,
  };
}

async function autocomplete(
  interaction: AutocompleteInteraction,
  config: ConnectorConfig,
  models: ModelProxy | undefined,
  log: OperatorLog,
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
      modelCatalog(policy, context, field.autocomplete, grant?.config).pipe(Effect.timeout("2 seconds")),
    );
    const query = String(focused.value).toLowerCase();
    const matches = catalog.filter((model) => `${model.ref} ${model.name}`.toLowerCase().includes(query)).slice(0, 25);
    if (matches.some((model) => model.ref.length > 100)) {
      throw new Error("model reference exceeds Discord autocomplete's 100-character limit");
    }
    await interaction.respond(matches.map((model) => ({ name: model.ref, value: model.ref })));
  } catch (error) {
    await log.recordFailure(interaction.id, {
      code: "AutocompleteFailure",
      message: error instanceof Error ? error.message : String(error),
      policy: selected.policy,
      stage: "models.catalog",
    });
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
    const observations: Array<{ stage: string; childUs: number; receivedMs: number; logWriteMs?: number }> = [];
    let droppedStages = 0;
    let firstOutputReceivedMs: number | undefined;
    let firstSendStartedMs: number | undefined;
    let firstSendCompletedMs: number | undefined;
    let firstDeltaLogMs: number | undefined;
    if (config.profiling) {
      yield* Effect.addFinalizer(() =>
        Effect.promise(() =>
          log.recordProfile(work.id, {
            readyMs: work.readyAt - work.receivedAt,
            activeMs: activeAt - work.receivedAt,
            totalMs: performance.now() - work.receivedAt,
            observations,
            droppedStages,
            firstOutputReceivedMs,
            firstSendStartedMs,
            firstSendCompletedMs,
            firstDeltaLogMs,
          }).catch(() => console.error(`[${work.id}] Profile write failed`))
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
    const target: RenderTarget = work.typingChannel || config.profiling
      ? {
        send: async (options) => {
          if (config.profiling) firstSendStartedMs ??= performance.now() - work.receivedAt;
          const message = await work.target.send(options);
          if (config.profiling) firstSendCompletedMs ??= performance.now() - work.receivedAt;
          return message;
        },
      }
      : work.target;
    if (work.typingChannel) {
      const channel = work.typingChannel;
      yield* Effect.forkScoped(
        Effect.gen(function* () {
          while (true) {
            const sent = yield* attempt(() => channel.sendTyping()).pipe(
              Effect.match({ onFailure: () => false, onSuccess: () => true }),
            );
            if (!sent) {
              yield* Effect.promise(() =>
                log.record(work.id, "typing.failed")
                  .catch(() => console.error(`[${work.id}] Typing diagnostic write failed`))
              );
              return;
            }
            yield* Effect.sleep("8 seconds");
          }
        }),
      );
    }
    const renderer = new DiscordRenderer(target, config.limits.outputMessages, policy.input !== undefined);
    const decoder = new TextDecoder("utf-8", { fatal: true });
    const started = performance.now();
    let firstDelta = true;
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
          if (event.stage.endsWith(".begin")) work.stage = event.stage.slice(0, -6);
          if (!config.profiling) return Effect.void;
          const received = performance.now();
          let observation: (typeof observations)[number] | undefined;
          if (config.profiling) {
            if (event.atUs === undefined) return Effect.fail(new Error("profile timestamp is unavailable"));
            if (observations.length < 256) {
              observation = { stage: event.stage, childUs: event.atUs, receivedMs: received - work.receivedAt };
              observations.push(observation);
            } else droppedStages++;
          }
          return Effect.promise(async () => {
            await log.record(work.id, event.stage, received - started);
            if (observation) observation.logWriteMs = performance.now() - received;
          });
        }
        if (
          config.profiling && !policy.input && (event.type === "append" || event.type === "emit") &&
          event.output.length > 0
        ) {
          firstOutputReceivedMs ??= performance.now() - work.receivedAt;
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
            const frame = JSON.parse(text);
            await renderer.event(text);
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
            if (frame.type === "delta" && frame.channel === "content" && firstDelta) {
              firstDelta = false;
              firstOutputReceivedMs ??= performance.now() - work.receivedAt;
              if (config.profiling) await log.record(work.id, "model.first_delta", performance.now() - started);
            }
          } else if (event.type === "append") {
            if (firstDelta) {
              firstDelta = false;
              const received = performance.now();
              await log.record(work.id, "model.first_delta", received - started);
              if (config.profiling) firstDeltaLogMs = performance.now() - received;
            }
            renderer.append(text);
          } else if (event.type === "result") await renderer.result(text);
          else renderer.write(text);
        });
      }),
    );
    yield* execution.pipe(Effect.timeout(config.limits.lifetimeMs));
    yield* Effect.promise(() => log.record(work.id, "request.completed", performance.now() - started));
  });
}
