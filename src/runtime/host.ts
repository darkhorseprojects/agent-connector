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
  invocationConfig,
  type InvocationContext,
  type Overrides,
  readConfig,
} from "../config.ts";
import { selectPolicy } from "../discord/routes.ts";
import { webBindings, webRequest } from "../imports/web.ts";
import { loadCredential } from "../discord/credentials.ts";
import { discord, discordBindings } from "../imports/discord.ts";
import { agentBindings, invokeAgent } from "../imports/agents.ts";
import { render } from "../discord/renderer.ts";
import { DiscordState, type Owner } from "../discord/state.ts";

const Origin = z.object({
  context: z.custom<InvocationContext>(),
  deployment: z.string(),
  profile: z.string(),
});
type Hosted = {
  definition: Deployment;
  profiles: Record<string, Agent>;
  client: LiveAgent;
  ownership?: Promise<Deno.FsFile>;
};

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

  open(definition: Deployment): Promise<Hosted> {
    this.signal.throwIfAborted();
    let opening = this.#agents.get(definition.handle);
    if (opening) {
      return opening.then((host) => {
        if (host.definition.deployment !== definition.deployment) {
          throw new Error(`Conflicting definition for ${definition.handle}`);
        }
        return host;
      });
    }
    opening = (async () => {
      const client = openAgent(definition, (value) => {
        const packet = z.object({ frame: z.unknown(), origin: z.unknown().optional() }).parse(value);
        if (!packet.origin) return;
        const { frame, messages } = render(packet.frame);
        const origin = Origin.parse(packet.origin);
        if (frame.agent !== definition.handle) throw new Error("Presentation author differs from deployment");
        const owner = {
          handle: definition.handle,
          store: frame.store,
          request: frame.request,
          context: origin.context,
        };
        this.state(definition).stage(
          owner,
          origin.context.channel,
          messages,
          frame.persist,
          frame.sequence,
          frame.inquiry === null || frame.inquiry === frame.root,
        );
        void this.flush(definition).catch((error) => console.error(formatDiagnostic(diagnostic(error))));
        if (frame.diagnostic) console.error(formatDiagnostic(frame.diagnostic, frame.request));
      }, (call, signal) => this.#invoke(definition, call, AbortSignal.any([this.signal, signal])));
      let host: Hosted | undefined;
      try {
        await client.ready;
        const profiles: Record<string, Agent> = Object.create(null);
        for (const name of Object.keys(definition.profiles)) {
          const config = Object.fromEntries(
            Object.entries({ ...definition.config, ...definition.profiles[name] })
              .filter(([, value]) => !JSON.stringify(value).includes("${")),
          );
          Object.assign(config, { directory: definition.instance, handle: definition.handle, profile: name });
          profiles[name] = configureParameters(
            definition,
            name,
            await client.call(definition.handle, "owner/describe", { config }),
          );
        }
        return host = { definition, profiles, client };
      } catch (error) {
        await client.close(definition.limits.stop_ms);
        throw error;
      } finally {
        void client.closed.finally(async () => {
          await host?.ownership?.then((lock) => lock.close(), () => {});
          if (this.#agents.get(definition.handle) === opening) this.#agents.delete(definition.handle);
        });
      }
    })();
    this.#agents.set(definition.handle, opening);
    return opening;
  }

  async call(agent: Agent, entry: string, input: Record<string, unknown> = {}, options: {
    context?: InvocationContext;
    override?: Overrides;
    view?: "agent" | "user";
    signal?: AbortSignal;
    caller?: string;
  } = {}) {
    const definition = agent.definition;
    const current = await readConfig(definition.instance);
    if (current.deployment !== definition.deployment) {
      throw new Error("Deployment authority changed; restart Connector");
    }
    const selected = options.context && selectPolicy(current, options.context);
    if (selected && (selected.policy !== agent.name || options.view === "user" && !selected.execute)) {
      throw new Error("Request route or direct-execution authority changed");
    }
    const host = await this.open(definition);
    const execution = options.view === "user" ? host.profiles[selected!.execute!] : agent;
    const variables = {
      ...options.context,
      guild: options.context?.guild ?? "",
      directory: definition.directory,
      instance: definition.instance,
    };
    const profiles = Object.fromEntries(
      Object.values(host.profiles).map((profile) => [profile.name, invocationConfig(profile, variables)]),
    );
    const config = invocationConfig(execution, variables, options.override);
    if (options.view === "user") {
      const field = agent.profile;
      if (!field?.inference || config[field.inference] !== false) {
        throw new Error("Direct execution must disable inference");
      }
      config[field.field] = invocationConfig(agent, variables, options.override);
    }
    const imports: Record<string, string> = Object.create(null);
    if (current.imports.discord) {
      for (const [name, documentation] of Object.entries(discordBindings)) {
        if (
          Object.values(current.routes.channels).some((route) =>
            route.methods.includes(name.slice(8) as typeof route.methods[number])
          )
        ) {
          imports[name] = documentation;
        }
      }
    }
    for (const provider of ["exa", "tinyfish"] as const) {
      if (current.imports[provider]) Object.assign(imports, webBindings[provider]);
    }
    for (const name of Object.keys(current.imports.agents)) {
      for (const [suffix, [, documentation]] of agentBindings) {
        imports[suffix ? `${name}/${suffix}` : name] = documentation;
      }
    }
    if (["self", "queue"].includes(entry) && options.context) {
      const expires = definition.limits.grant_lifetime_ms ? Date.now() + definition.limits.grant_lifetime_ms : null;
      input = {
        ...input,
        deadline: expires === null ? undefined : expires / 1000,
        connector: { context: options.context, deployment: definition.deployment, expires, profile: execution.name },
      };
    }
    if (entry === "resume") {
      input = { ...input, after: this.state(definition).observations(definition.handle) };
    }
    if (
      ["init", "self", "queue", "resume", "append", "cancel", "memory/summarize", "memory/invalidate"]
        .includes(entry) || entry === "world" && input.action === "rewind"
    ) {
      host.ownership ??= (async () => {
        const directory = join(definition.instance, ".agc");
        await Deno.mkdir(directory, { recursive: true, mode: 0o700 });
        const lock = await Deno.open(join(directory, "agent.lock"), { create: true, write: true, mode: 0o600 });
        if (!await lock.tryLock(true)) {
          lock.close();
          throw new Error("Agent is already hosted by another Connector");
        }
        return lock;
      })();
      await host.ownership;
    }
    return await host.client.call(
      options.caller ?? options.context?.member ?? definition.handle,
      `owner/${entry}`,
      { ...input, config, profiles },
      imports,
      options.signal,
    );
  }

  async authorize(owner: Owner): Promise<void> {
    const hosts = await Promise.all(this.#agents.values());
    const host = hosts.find(({ definition }) => definition.handle === owner.handle);
    if (!host) throw new Error("Delivery owner is not hosted");
    const origin = Origin.parse(
      await this.call(host.profiles[owner.context.policy], "authorize", {
        request: owner.request,
        store: owner.store,
      }, { context: owner.context, signal: this.signal }),
    );
    const current = await readConfig(host.definition.instance);
    const selected = selectPolicy(current, origin.context);
    if (
      current.deployment !== origin.deployment || selected.policy !== origin.context.policy ||
      origin.profile !== selected.policy && origin.profile !== selected.execute
    ) throw new Error("Delivery authority changed");
    const credential = await loadCredential(current.handle);
    if (credential.application !== origin.context.application) throw new Error("Delivery application changed");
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
    await this.state(definition).flush(await this.api(definition.handle), (owner) => this.authorize(owner));
  }

  async #invoke(definition: Deployment, call: Extract<Message, { type: "call" }>, signal: AbortSignal) {
    const current = await readConfig(definition.instance);
    if (current.deployment !== definition.deployment) throw new Error("Caller authority changed");
    const [name, suffix = "", ...rest] = call.method.split("/");
    if (rest.length || call.method.endsWith("/")) throw new Error("Unknown binding");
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
