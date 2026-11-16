import { API } from "@discordjs/core/http-only";
import { REST } from "@discordjs/rest";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { setTimeout } from "node:timers/promises";
import { type Decision, type Settings, type Source } from "./config.ts";
import { diagnostic, formatDiagnostic, type LiveAgent, openAgent } from "./process.ts";
import { Policy } from "./policy.ts";
import { loadCredential } from "./credentials/discord.ts";
import { webBindings, webRequest } from "./imports/web.ts";
import { discord, discordBindings } from "./imports/discord.ts";
import { invokeAgent } from "./imports/agents.ts";

type Hosted = { settings: Settings; client: LiveAgent; tail: Promise<void> };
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
      const { imports: _old, ...previous } = existing.settings.janet;
      const { imports: _next, ...next } = settings.janet;
      if (!isDeepStrictEqual(previous, next)) throw new Error("Conflicting runtime for the same agent handle");
      return existing;
    }
    const client = openAgent(settings);
    const hosted = { settings, client, tail: Promise.resolve() };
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
  async invoke(
    decision: Decision,
    source: Source,
    input: Uint8Array,
    emit?: (output: unknown, signal: AbortSignal) => Promise<void> | void,
    signal: AbortSignal = this.signal,
    chain: readonly string[] = [],
  ): Promise<unknown> {
    const settings = decision.settings;
    if (chain.includes(settings.handle)) throw new Error("Agent invocation would form a cycle");
    const hosted = this.open(settings);
    const previous = hosted.tail;
    const turn = Promise.withResolvers<void>();
    hosted.tail = turn.promise;
    await previous;
    const active = AbortSignal.any([
      this.signal,
      signal,
      ...(settings.limits.invocation_ms ? [AbortSignal.timeout(settings.limits.invocation_ms)] : []),
    ]);
    const typing = new AbortController();
    let activity = Promise.resolve();
    try {
      await this.authorize(decision, source, { kind: "invoke" }, active);
      const bindings = new Map<string, Binding>();
      for (const provider of ["exa", "tinyfish"] as const) {
        if (settings.janet.imports[provider] !== true) continue;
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
      if (settings.janet.imports.discord === true) {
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
      for (const [alias, peer] of Object.entries(settings.janet.imports)) {
        if (typeof peer === "boolean") continue;
        bindings.set(`${alias}/invoke`, {
          documentation: peer.documentation,
          invoke: (params, signal) =>
            invokeAgent(
              this,
              peer.policy,
              settings.handle,
              z.string().parse(params),
              signal,
              [...chain, settings.handle],
            ),
        });
      }
      if (emit) {
        bindings.set("output", {
          documentation:
            '(output {:type "response" :text text}) publishes typed text; optional language and footer. Types: reasoning, response, tool-call, tool-result. Returns nil.',
          invoke: async (params, signal) => {
            await emit(params, signal);
            return null;
          },
        });
      }
      await hosted.client.ready;
      active.throwIfAborted();
      if (source.platform === "discord") {
        const signal = AbortSignal.any([active, typing.signal]);
        activity = (async () => {
          try {
            const api = await this.api(source.connector!);
            while (!signal.aborted) {
              await this.authorize(decision, source, { kind: "typing", channel: source.resource.channel }, signal);
              await api.channels.showTyping(source.resource.channel!, { signal });
              await setTimeout(8000, undefined, { signal });
            }
          } catch (error) {
            if (!signal.aborted) console.error(formatDiagnostic(diagnostic(error)));
          }
        })();
      }
      return await hosted.client.call(
        source.subject.handle,
        "invoke",
        [
          Buffer.from(input).toString("base64"),
          settings.config,
          Object.fromEntries([...bindings].map(([name, binding]) => [name, binding.documentation])),
        ],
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
            params: call.params,
          }, signal);
          return await binding.invoke(call.params, signal);
        },
        active,
      );
    } finally {
      typing.abort();
      await activity;
      turn.resolve();
    }
  }
  async [Symbol.asyncDispose]() {
    this.#stop.abort();
    await Promise.all([...this.#agents.values()].map(({ client, settings }) => client.close(settings.limits.stop_ms)));
  }
}
