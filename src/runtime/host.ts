import { API } from "@discordjs/core/http-only";
import { REST } from "@discordjs/rest";
import type { Message } from "@darkhorseprojects/portable-agents";
import { join } from "node:path";
import { z } from "zod";
import { diagnostic, formatDiagnostic, type LiveAgent, openAgent } from "./agent.ts";
import {
  type Agent,
  configureParameters,
  type Deployment,
  expandTemplate,
  type InvocationContext,
  invocationOptions,
  type Overrides,
  readConfig,
} from "../config.ts";
import { selectPolicy } from "../discord/routes.ts";
import { webBindings, webRequest } from "../imports/web.ts";
import { loadCredential } from "../discord/credentials.ts";
import { discord, discordBindings } from "../imports/discord.ts";
import { agentBindings, invokeAgent } from "../imports/agents.ts";
import { render } from "../discord/renderer.ts";
import { DiscordState, type RouteTicket } from "../discord/state.ts";

type Hosted = { definition: Deployment; profiles: Record<string, Agent>; client: LiveAgent };
export class Imports {
  readonly sessions = new Map<string, Record<string, unknown>>();
  readonly #agents = new Map<string, Promise<Hosted>>();
  readonly #states = new Map<string, DiscordState>();
  readonly #apis = new Map<string, API>();
  readonly #stop = new AbortController();
  get signal() {
    return this.#stop.signal;
  }
  state({ instance, limits }: Deployment) {
    let state = this.#states.get(instance);
    if (!state) {
      state = new DiscordState(instance, limits.output_messages, this.signal);
      this.#states.set(instance, state);
    }
    return state;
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
      await Deno.mkdir(join(definition.instance, ".agc"), { recursive: true, mode: 0o700 });
      const ownership = await Deno.open(join(definition.instance, ".agc", "agent.lock"), {
        create: true,
        write: true,
        mode: 0o600,
      });
      if (!await ownership.tryLock(true)) {
        ownership.close();
        throw new Error("Agent already has a Connector host");
      }
      let client: LiveAgent | undefined;
      try {
        client = openAgent(definition, (value) => {
          const { event, messages } = render(value);
          this.state(definition).stage(event, messages);
          if (event.context && definition.imports.discord) {
            void this.flush(definition).catch((error) => console.error(formatDiagnostic(diagnostic(error))));
          }
        }, (call, signal) => this.#invoke(definition, call, AbortSignal.any([this.signal, signal])));
        await client.ready;
        const imports: Record<string, string> = await agentBindings(definition);
        if (definition.imports.discord) {
          for (const [name, documentation] of Object.entries(discordBindings)) {
            if (
              Object.values(definition.routes.channels).some((route) =>
                route.methods.includes(name.slice(8) as typeof route.methods[number])
              )
            ) imports[name] = documentation;
          }
        }
        for (const provider of ["exa", "tinyfish"] as const) {
          if (definition.imports[provider]) Object.assign(imports, webBindings[provider]);
        }
        const settings = expandTemplate({
          config: definition.config,
          profiles: definition.profiles,
          profile: definition.profile,
        }, { directory: definition.directory, instance: definition.instance });
        const result = z.object({ profiles: z.record(z.string(), z.unknown()) }).parse(
          await client.call(definition.handle, "app/open", { settings, initialize }, imports),
        );
        const profiles = Object.fromEntries(
          Object.keys(definition.profiles).map((
            name,
          ) => [name, configureParameters(definition, name, result.profiles[name])]),
        );
        return { definition, profiles, client };
      } catch (error) {
        if (client) await client.close(definition.limits.stop_ms);
        else ownership.close();
        throw error;
      } finally {
        void client?.closed.finally(() => {
          ownership.close();
          this.#agents.delete(definition.handle);
        });
      }
    })();
    this.#agents.set(definition.handle, opening);
    return opening;
  }
  async call(agent: Agent, method: string, source: unknown = {}, options: {
    context?: InvocationContext;
    override?: Overrides;
    view?: "agent" | "user";
    signal?: AbortSignal;
    caller?: string;
  } = {}) {
    const definition = agent.definition;
    const current = await readConfig(definition.instance);
    if (current.deployment !== definition.deployment) throw new Error("Deployment changed; restart Connector");
    const selected = options.context && selectPolicy(current, options.context);
    if (selected && (selected.policy !== agent.name || options.view === "user" && !selected.execute)) {
      throw new Error("Route or direct-execution authority changed");
    }
    const host = await this.open(definition);
    const execution = options.view === "user" ? host.profiles[selected!.execute!] : agent;
    let params: Record<string, unknown> = {
      ...z.record(z.string(), z.unknown()).parse(source),
      profile: execution.name,
    };
    let ticket: { id: string; route: RouteTicket } | undefined;
    if (options.context) {
      const state = this.state(definition);
      const request = String(params.request ?? `${method}:${options.context.application}:${options.context.message}`);
      ticket = state.issue(
        definition,
        options.context,
        execution.name,
        request,
        execution.retain,
        JSON.stringify([method, params, options.override]),
      );
      if (ticket.route.admission && method === "app/submit") return ticket.route.admission;
      params = {
        ...params,
        options: invocationOptions(execution, options.override),
        state: ticket.route.state,
        context: ticket.id,
      };
    }
    const value = await host.client.call(
      options.caller ?? options.context?.member ?? definition.handle,
      method,
      params,
      undefined,
      options.signal,
    );
    if (ticket && (method === "app/submit" || method === "app/command")) {
      const admission = z.object({ work: z.unknown().optional(), state: z.unknown().optional() }).passthrough().parse(
        value,
      );
      this.state(definition).admitted(ticket.id, admission);
    }
    return value;
  }
  async observe(definition: Deployment) {
    const host = await this.open(definition);
    return await host.client.call(definition.handle, "app/observe", { cursors: this.state(definition).observations() });
  }
  async authorize(definition: Deployment, ticket: RouteTicket) {
    const current = await readConfig(definition.instance);
    const selected = selectPolicy(current, ticket.context);
    if (
      current.deployment !== ticket.deployment || selected.policy !== ticket.context.policy ||
      ticket.profile !== selected.policy && ticket.profile !== selected.execute ||
      ticket.expires !== null && ticket.expires <= Date.now()
    ) throw new Error("Delivery authority changed or expired");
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
    const [name, suffix, ...rest] = call.method.split("/");
    if (!suffix || rest.length) throw new Error("Unknown binding");
    if (name === "exa" || name === "tinyfish") {
      if (!current.imports[name] || suffix !== "search" && suffix !== "fetch") {
        throw new Error("Web binding is not granted");
      }
      return await webRequest(name, suffix, call.params, current.limits, signal);
    }
    if (name === "discord") {
      if (!current.imports.discord) throw new Error("Discord import is not granted");
      return await discord(await this.api(current.handle), suffix, call.params, current.routes.channels, signal);
    }
    return await invokeAgent(this, current, name, suffix, call, signal);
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
