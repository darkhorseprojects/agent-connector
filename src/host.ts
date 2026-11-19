import {
  AgentDescription,
  type LiveAgent,
  openAgent,
  type Output,
  Prepared,
  type Schema,
} from "@darkhorseprojects/portable-agents";
import { API } from "@discordjs/core/http-only";
import { REST } from "@discordjs/rest";
import { setTimeout } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { context, type Decision, type Settings, type Source } from "./config.ts";
import { trace } from "./process.ts";
import { Policy } from "./policy.ts";
import { loadCredential } from "./credentials/discord.ts";
import { webBindings, webRequest } from "./imports/web.ts";
import { discord, discordBindings } from "./imports/discord.ts";

type Hosted = { settings: Settings; client: LiveAgent };
type Binding = { documentation: string; invoke: (params: unknown, signal: AbortSignal) => Promise<unknown> };

export class Host {
  readonly #agents = new Map<string, Hosted>();
  readonly #apis = new Map<string, API>();
  readonly #stop = new AbortController();
  constructor(readonly policy: Policy) {}
  get signal() {
    return this.#stop.signal;
  }
  open(settings: Settings) {
    this.signal.throwIfAborted();
    const existing = this.#agents.get(settings.handle);
    if (existing) {
      if (!isDeepStrictEqual(existing.settings.janet, settings.janet)) {
        throw new Error("Conflicting runtime for the same agent handle");
      }
      return existing;
    }
    const client = openAgent(settings.handle, settings.janet);
    trace("agent-open", { handle: settings.handle, directory: settings.janet.directory });
    const hosted = { settings, client };
    this.#agents.set(settings.handle, hosted);
    void client.closed.then(() => this.#agents.delete(settings.handle));
    return hosted;
  }
  async api(handle: string) {
    const credential = await loadCredential(handle);
    let api = this.#apis.get(credential.application);
    if (!api) {
      api = new API(new REST({ version: "10", retries: 0 }));
      this.#apis.set(credential.application, api);
    }
    api.rest.setToken(credential.token);
    return api;
  }
  async authorize(
    decision: Decision,
    source: Source,
    operation: Readonly<Record<string, unknown>>,
    signal: AbortSignal,
  ) {
    signal.throwIfAborted();
    let current = source;
    if (source.platform === "discord") {
      const credential = await loadCredential(source.connector!);
      if (credential.application !== source.resource.application) throw new Error("Discord application changed");
      if (source.resource.guild) {
        const member = await (await this.api(source.connector!)).guilds.getMember(
          source.resource.guild,
          source.subject.handle.slice("discord:user:".length),
          { signal },
        );
        current = { ...source, subject: { ...source.subject, roles: member.roles } };
      }
    }
    await this.policy.authorize(decision, current, operation, signal);
  }
  async describe(settings: Settings) {
    const started = performance.now();
    const discovery = AgentDescription.parse(
      await this.open(settings).client.call(
        settings.handle,
        "describe",
        settings.config,
        () => Promise.reject(new Error("Discovery cannot invoke imports")),
        this.signal,
      ),
    );
    trace("describe", {
      handle: settings.handle,
      ms: Math.round(performance.now() - started),
      commands: discovery.commands.length,
    });
    const discord = settings.imports.discord;
    const options = Object.fromEntries(
      (typeof discord === "object" && "options" in discord ? discord.options : []).map((path) => {
        let field: Schema | boolean | undefined = discovery.configSchema;
        for (const name of path.split(".")) {
          if (
            !["__proto__", "prototype", "constructor"].includes(name) && field && typeof field === "object" &&
            field.type === "object" && field.properties &&
            Object.hasOwn(field.properties, name)
          ) field = field.properties[name];
          else throw new Error(`Unknown config path: ${path}`);
        }
        if (
          !field || typeof field !== "object" ||
          (field.type !== "integer" && field.type !== "boolean" && field.type !== "string")
        ) {
          throw new Error(`Unsupported Discord option: ${path}`);
        }
        return [path, { ...field, type: field.type }] as const;
      }),
    );
    return { ...discovery, options };
  }
  activate(settings: Settings, policy: string) {
    return this.open(settings).client.call(
      settings.handle,
      "activate",
      [settings.config, policy],
      () => Promise.reject(new Error("Activation cannot invoke imports")),
      this.signal,
    );
  }
  async call(decision: Decision, source: Source, kind: string, method: string, params: unknown, signal: AbortSignal) {
    const started = performance.now();
    await this.authorize(decision, source, { kind }, signal);
    try {
      return await this.open(decision.settings).client.call(
        source.subject.handle,
        method,
        params,
        () => Promise.reject(new Error(`${method} cannot invoke imports`)),
        signal,
      );
    } finally {
      trace("agent-call", { handle: decision.settings.handle, method, ms: Math.round(performance.now() - started) });
    }
  }
  async invoke(
    decision: Decision,
    source: Source,
    input: Uint8Array,
    emit?: (output: Output, signal: AbortSignal) => Promise<void> | void,
    signal: AbortSignal = this.signal,
    chain: readonly string[] = [],
  ): Promise<unknown> {
    let settings = decision.settings;
    const started = performance.now();
    if (chain.includes(settings.handle)) throw new Error("Agent invocation would form a cycle");
    const hosted = this.open(settings);
    const active = AbortSignal.any([
      this.signal,
      signal,
      ...(settings.limits.invocation_ms ? [AbortSignal.timeout(settings.limits.invocation_ms)] : []),
    ]);
    if (source.platform === "agent" && (await this.describe(settings)).methods.includes("prepare")) {
      const prepared = Prepared.parse(
        await this.call(decision, source, "configure", "prepare", [
          settings.config,
          context(source, decision.policy),
          {
            key: source.event.id,
            at: new Date().toISOString(),
            text: new TextDecoder("utf-8", { fatal: true }).decode(input),
            policy: decision.policy,
          },
        ], active),
      );
      settings = { ...settings, config: prepared.config };
      decision = { ...decision, settings };
      input = new TextEncoder().encode(JSON.stringify(prepared.input));
    }
    await this.authorize(decision, source, { kind: "invoke" }, active);
    const bindings = new Map<string, Binding>();
    for (const provider of ["exa", "tinyfish"] as const) {
      if (settings.imports[provider] !== true) continue;
      for (const [method, documentation] of Object.entries(webBindings[provider])) {
        bindings.set(method, {
          documentation,
          invoke: (params, signal) =>
            webRequest(
              provider,
              method.endsWith("/search") ? "search" : "fetch",
              params,
              settings.limits,
              signal,
            ),
        });
      }
    }
    if (settings.imports.discord) {
      for (const [method, documentation] of Object.entries(discordBindings)) {
        bindings.set(method, {
          documentation,
          invoke: async (params, signal) =>
            discord(
              await this.api(settings.handle),
              method.slice("discord/".length),
              params,
              source.resource.channel,
              signal,
            ),
        });
      }
    }
    for (const [alias, peer] of Object.entries(settings.imports)) {
      if (typeof peer === "boolean" || !("policy" in peer)) continue;
      bindings.set(`${alias}/invoke`, {
        documentation: peer.documentation,
        invoke: async (params, signal) => {
          const input = z.string().parse(params);
          const source: Source = {
            platform: "agent",
            connector: null,
            subject: { handle: settings.handle, roles: [] },
            resource: {
              application: null,
              channel: null,
              parent: null,
              guild: null,
              conversation: crypto.randomUUID(),
            },
            event: { id: crypto.randomUUID(), dm: false, mentioned: false, command: null },
            requested_policy: peer.policy,
          };
          const decision = await this.policy.select(source, signal);
          if (!decision || decision.policy !== peer.policy) {
            throw new Error("Peer policy does not authorize this agent");
          }
          return await this.invoke(
            decision,
            source,
            new TextEncoder().encode(input),
            undefined,
            signal,
            [...chain, settings.handle],
          );
        },
      });
    }
    if (emit) {
      bindings.set("output", {
        documentation:
          '(output {:type "text/plain" :data bytes :final true}) sends a chunk. Optional id and reply name published items. Wait for acknowledgement before continuing.',
        invoke: async (params, signal) => {
          await emit(params as Output, signal);
          return null;
        },
      });
    }
    const stopTyping = new AbortController();
    const typing = async () => {
      if (source.platform !== "discord" || source.event.command && source.event.command.name !== "agent") return;
      const signal = AbortSignal.any([active, stopTyping.signal]);
      try {
        await setTimeout(700, undefined, { signal });
        while (!signal.aborted) {
          const channel = source.resource.channel!;
          await this.authorize(decision, source, { kind: "typing", channel }, signal);
          await (await this.api(source.connector!)).channels.showTyping(channel, { signal });
          await setTimeout(8000, undefined, { signal });
        }
      } catch (error) {
        if (!signal.aborted) console.error(error);
      }
    };
    const indicator = typing();
    try {
      const value = await hosted.client.invoke(
        source.subject.handle,
        input,
        settings.config,
        Object.fromEntries([...bindings].map(([name, binding]) => [name, binding.documentation])),
        async (call, connection) => {
          const binding = bindings.get(call.method);
          if (!binding) throw new Error("Import is not granted");
          const signal = AbortSignal.any([active, connection]);
          const provider = call.method.split("/")[0];
          const channel = provider === "discord"
            ? z.record(z.string(), z.unknown()).parse(call.params).channel ?? source.resource.channel
            : source.resource.channel;
          await this.authorize(decision, source, {
            kind: call.method === "output" ? "output" : "import",
            provider,
            method: call.method,
            channel,
            params: call.method === "output"
              ? { ...call.params as Output, data: (call.params as Output).data.toBase64() }
              : call.params,
          }, signal);
          return await binding.invoke(call.params, signal);
        },
        active,
      );
      trace("invoke", {
        handle: settings.handle,
        bytes: input.length,
        ms: Math.round(performance.now() - started),
      });
      return value;
    } finally {
      stopTyping.abort();
      await indicator;
    }
  }
  async [Symbol.asyncDispose]() {
    this.#stop.abort();
    await Promise.all([...this.#agents.values()].map(({ client, settings }) => client.close(settings.limits.stop_ms)));
  }
}
