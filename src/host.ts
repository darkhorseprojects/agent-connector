import { API } from "@discordjs/core/http-only";
import { REST } from "@discordjs/rest";
import type { Message } from "@darkhorseprojects/portable-agents";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { setTimeout } from "node:timers/promises";
import { z } from "zod";
import { diagnostic, formatDiagnostic, type LiveAgent, openAgent } from "./process.ts";
import {
  type Agent,
  configureParameters,
  type Deployment,
  type InvocationContext,
  invocationOptions,
  type Overrides,
  readConfig,
} from "./config.ts";
import { selectPolicy } from "./discord/routes.ts";
import { webBindings, webRequest } from "./imports/web.ts";
import { loadCredential } from "./credentials/discord.ts";
import { discord, discordBindings } from "./imports/discord.ts";
import { agentBindings, invokeAgent } from "./imports/agents.ts";
import { DiscordState, type RouteTicket } from "./discord/state.ts";
import { Notification } from "./interaction.ts";

type Hosted = { definition: Deployment; profiles: Record<string, Agent>; client: LiveAgent };
export class Host {
  readonly #agents = new Map<string, Promise<Hosted>>();
  readonly #states = new Map<string, DiscordState>();
  readonly #apis = new Map<string, API>();
  readonly #typing = new Set<string>();
  readonly #stop = new AbortController();
  get signal() {
    return this.#stop.signal;
  }
  state({ instance }: Deployment) {
    let state = this.#states.get(instance);
    if (!state) {
      state = new DiscordState(this.signal);
      this.#states.set(instance, state);
    }
    return state;
  }
  async scope(definition: Deployment, id: string) {
    const [payload, signature, extra] = id.split(".");
    if (!payload || !signature || extra !== undefined) throw new Error("Invalid invocation scope");
    const credential = await loadCredential(definition.handle);
    const expected = createHmac("sha256", credential.token).update(payload).digest();
    const supplied = Buffer.from(signature, "base64url");
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
      throw new Error("Invalid scope signature");
    }
    const scope = JSON.parse(Buffer.from(payload, "base64url").toString()) as RouteTicket;
    await this.authorize(definition, scope);
    return scope;
  }
  open(definition: Deployment, initialize = false): Promise<Hosted> {
    this.signal.throwIfAborted();
    const existing = this.#agents.get(definition.handle);
    if (existing) {
      return existing.then((host) => {
        if (host.definition.deployment !== definition.deployment || initialize) {
          throw new Error("Conflicting or already-open deployment");
        }
        return host;
      });
    }
    const opening = (async () => {
      let client: LiveAgent | undefined;
      let observed = Promise.resolve();
      try {
        client = openAgent(definition, (value) => {
          observed = observed.then(async () => {
            const event = Notification.parse(value);
            const state = this.state(definition);
            if (event.context && !state.scope(event.context)) {
              state.restore(event.context, await this.scope(definition, event.context));
            }
            const profile = event.context ? state.scope(event.context)!.profile : definition.profile;
            const staged = state.stage(event, definition.policies[profile].limits);
            if (event.kind === "busy" && event.value && event.context) {
              const scope = state.scope(event.context)!;
              const channel = scope.context.channel;
              const key = `${definition.instance}:${channel}`;
              if (!this.#typing.has(key)) {
                this.#typing.add(key);
                void (async () => {
                  try {
                    const api = await this.api(definition.handle);
                    while (!this.signal.aborted && state.busy(channel)) {
                      await this.authorize(definition, scope);
                      await api.channels.showTyping(channel, { signal: this.signal });
                      await setTimeout(8000, undefined, { signal: this.signal });
                    }
                  } catch (error) {
                    if (!this.signal.aborted) console.error(formatDiagnostic(diagnostic(error)));
                  } finally {
                    this.#typing.delete(key);
                  }
                })();
              }
            }
            if (staged) {
              void this.flush(definition).catch((error) => console.error(formatDiagnostic(diagnostic(error))));
            }
          }).catch((error) => console.error(formatDiagnostic(diagnostic(error))));
        }, (call, signal) => this.#invoke(definition, call, AbortSignal.any([this.signal, signal])));
        await client.ready;
        const imports: Record<string, Record<string, string>> = {};
        for (const [name, policy] of Object.entries(definition.policies)) {
          const bindings = await agentBindings(definition, name);
          for (const [binding, documentation] of Object.entries(discordBindings)) {
            if (
              policy.imports.discord?.methods.includes(
                binding.slice(8) as typeof policy.imports.discord.methods[number],
              )
            ) bindings[binding] = documentation;
          }
          for (const provider of ["exa", "tinyfish"] as const) {
            if (policy.imports[provider]) Object.assign(bindings, webBindings[provider]);
          }
          imports[name] = bindings;
        }
        const result = z.object({ profiles: z.record(z.string(), z.unknown()) }).parse(
          await client.call(definition.handle, "app/open", {
            settings: {
              profiles: Object.fromEntries(
                Object.entries(definition.policies).map(([name, policy]) => [name, policy.config]),
              ),
              profile: definition.profile,
              imports,
            },
            initialize,
          }),
        );
        const profiles = Object.fromEntries(
          Object.keys(definition.policies).map((
            name,
          ) => [name, configureParameters(definition, name, result.profiles[name])]),
        );
        return { definition, profiles, client };
      } catch (error) {
        if (client) await client.close(definition.limits.stop_ms);
        throw error;
      } finally {
        void client?.closed.finally(() => this.#agents.delete(definition.handle));
      }
    })();
    this.#agents.set(definition.handle, opening);
    return opening;
  }
  async call(agent: Agent, method: string, source: unknown = {}, options: {
    context?: InvocationContext;
    override?: Overrides;
    signal?: AbortSignal;
    caller?: string;
  } = {}) {
    const definition = agent.definition;
    const current = await readConfig(definition.instance);
    if (current.deployment !== definition.deployment) throw new Error("Deployment changed; restart Connector");
    if (options.context && selectPolicy(current, options.context).policy !== agent.name) {
      throw new Error("Route authority changed");
    }
    const host = await this.open(definition);
    let params: Record<string, unknown> = { ...z.record(z.string(), z.unknown()).parse(source), profile: agent.name };
    let ticket: { id: string; route: RouteTicket } | undefined;
    if (options.context) {
      const state = this.state(definition);
      const selected = state.session(options.context);
      params = {
        ...params,
        options: invocationOptions(agent, options.override ?? selected.options),
        state: selected.state,
      };
      if (method === "app/submit") {
        const request = String(params.request ?? `message:${options.context.application}:${options.context.message}`);
        const credential = await loadCredential(definition.handle);
        ticket = state.issue(
          definition,
          options.context,
          agent.name,
          request,
          createHash("sha256").update(JSON.stringify([method, source, params.options])).digest("hex"),
          credential.token,
        );
        if (ticket.route.admission) return ticket.route.admission;
        params.state = ticket.route.state;
        params.context = ticket.id;
      }
    }
    const value = await host.client.call(
      options.caller ?? options.context?.member ?? definition.handle,
      method,
      params,
      undefined,
      options.signal,
    );
    if (ticket) {
      this.state(definition).admitted(
        ticket.id,
        z.object({ work: z.unknown(), state: z.unknown().optional() }).parse(value),
      );
    } else if (options.context && method === "app/command") {
      const result = z.object({ state: z.unknown().optional() }).parse(value);
      if (result.state !== undefined) {
        const selected = this.state(definition).session(options.context);
        selected.state = result.state;
        selected.ticket = undefined;
      }
    }
    return value;
  }
  async observe(definition: Deployment) {
    const host = await this.open(definition);
    const cursors = this.state(definition).observations();
    return await host.client.call(definition.handle, "app/observe", Object.keys(cursors).length ? { cursors } : {});
  }
  async authorize(definition: Deployment, ticket: RouteTicket) {
    const current = await readConfig(definition.instance);
    if (
      current.deployment !== ticket.deployment || selectPolicy(current, ticket.context).policy !== ticket.profile ||
      ticket.profile !== ticket.context.policy || ticket.expires !== null && ticket.expires <= Date.now()
    ) throw new Error("Routing authority changed or expired");
    if ((await loadCredential(current.handle)).application !== ticket.context.application) {
      throw new Error("Delivery application changed");
    }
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
  async flush(definition: Deployment) {
    await this.state(definition).flush(
      await this.api(definition.handle),
      (ticket) => this.authorize(definition, ticket),
    );
  }
  async #invoke(definition: Deployment, call: Extract<Message, { type: "call" }>, signal: AbortSignal) {
    const current = await readConfig(definition.instance);
    if (current.deployment !== definition.deployment) throw new Error("Caller authority changed");
    const scope = call.context ? await this.scope(current, call.context) : undefined;
    if (!scope && Object.keys(current.policies).length !== 1) throw new Error("Invocation scope required");
    const profile = scope?.profile ?? current.profile;
    const policy = current.policies[profile];
    const [name, suffix, ...rest] = call.method.split("/");
    if (!suffix || rest.length) throw new Error("Unknown binding");
    if (name === "exa" || name === "tinyfish") {
      if (!policy.imports[name] || suffix !== "search" && suffix !== "fetch") {
        throw new Error("Web binding is not granted");
      }
      return await webRequest(name, suffix, call.params, policy.limits, signal);
    }
    if (name === "discord") {
      if (!policy.imports.discord || !scope) throw new Error("Scoped Discord import required");
      return await discord(
        await this.api(current.handle),
        suffix,
        call.params,
        policy.imports.discord,
        scope.context,
        signal,
      );
    }
    return await invokeAgent(this, current, profile, name, suffix, call, signal);
  }
  async [Symbol.asyncDispose]() {
    this.#stop.abort();
    const hosts = await Promise.allSettled(this.#agents.values());
    await Promise.all(
      hosts.flatMap((host) =>
        host.status === "fulfilled" ? [host.value.client.close(host.value.definition.limits.stop_ms)] : []
      ),
    );
  }
}
