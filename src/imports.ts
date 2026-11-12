import { API } from "@discordjs/core/http-only";
import { REST } from "@discordjs/rest";
import type { Message } from "@darkhorseprojects/portable-agents";
import { join } from "node:path";
import { z } from "zod";
import { diagnostic, formatDiagnostic, Handle, type LiveAgent, openAgent } from "./agent.ts";
import {
  type Agent,
  configureParameters,
  type Deployment,
  invocationConfig,
  type InvocationContext,
  type Limits,
  type Overrides,
  readConfig,
} from "./config.ts";
import { selectPolicy } from "./route.ts";
import { webBindings, webRequest } from "./web.ts";
import { loadCredential } from "./discord/credentials.ts";
import { discord, discordBindings } from "./discord/capability.ts";
import { render } from "./discord/renderer.ts";
import { DiscordState, type Owner } from "./discord/state.ts";

const Origin = Handle.extend({
  context: z.custom<InvocationContext>(),
  deployment: z.string(),
  expires: z.number().nullable(),
  publish: z.boolean(),
  view: z.enum(["agent", "user"]),
});
const peerBindings = new Map([
  ["", ["self", "Admit independent work; supply text or code and optional persist. Returns a work handle."]],
  ["status", ["status", "Read a work handle's root outcome."]],
  ["wait", ["wait", "Wait for a work handle's root outcome."]],
]);
type Hosted = { agent: Agent; client: LiveAgent; ownership?: Promise<Deno.FsFile> };

export class Imports {
  readonly sessions = new Map<string, Record<string, unknown>>();
  readonly #agents = new Map<string, Promise<Hosted>>();
  readonly #states = new Map<string, DiscordState>();
  readonly #apis = new Map<string, API>();
  readonly #stop = new AbortController();

  constructor(readonly limits: Limits) {}

  get signal() {
    return this.#stop.signal;
  }

  state(directory: string) {
    let state = this.#states.get(directory);
    if (!state) {
      state = new DiscordState(directory, this.limits.output_messages, this.signal);
      this.#states.set(directory, state);
    }
    return state;
  }

  open(deployment: Deployment): Promise<Hosted> {
    this.signal.throwIfAborted();
    let opening = this.#agents.get(deployment.handle);
    if (opening) {
      return opening.then((host) => {
        if (host.agent.deployment !== deployment.deployment) {
          throw new Error(`Conflicting resolved definition for ${deployment.handle}`);
        }
        return host;
      });
    }
    opening = (async () => {
      const client = openAgent(deployment, (value) => {
        const packet = z.object({ frame: z.unknown(), origin: z.unknown().optional() }).parse(value);
        if (!packet.origin) return;
        const { frame, messages } = render(packet.frame);
        const origin = Origin.parse({
          ...packet.origin as object,
          script: frame.root,
          store: frame.store,
          request: frame.request,
          persist: frame.persist,
        });
        if (!origin.publish) return;
        if (frame.agent !== deployment.handle) throw new Error("Presentation author differs from deployment");
        const owner = {
          handle: deployment.handle,
          store: frame.store,
          request: frame.request,
          context: origin.context,
        };
        this.state(deployment.instance).stage(owner, origin.context.channel, messages, frame.persist, frame.sequence);
        void this.flush(deployment.instance).catch((error) => console.error(formatDiagnostic(diagnostic(error))));
        if (frame.diagnostic) console.error(formatDiagnostic(frame.diagnostic, frame.request));
      }, (call, signal) => this.#invoke(deployment, call, AbortSignal.any([this.signal, signal])));
      let host: Hosted | undefined;
      try {
        await client.ready;
        const config = Object.fromEntries(
          Object.entries(deployment.config).filter(([, value]) => !JSON.stringify(value).includes("${")),
        );
        Object.assign(config, { directory: deployment.instance, handle: deployment.handle });
        const agent = configureParameters(
          deployment,
          await client.call(deployment.handle, "owner/describe", { config }),
        );
        if (agent.user) {
          const user = Object.fromEntries(
            Object.entries(agent.user.config).filter(([, value]) => !JSON.stringify(value).includes("${")),
          );
          await client.call(agent.handle, "owner/describe", {
            config: { ...user, directory: agent.instance, handle: agent.handle },
          });
        }
        return host = { agent, client };
      } catch (error) {
        await client.close(this.limits.stop_ms);
        throw error;
      } finally {
        void client.closed.finally(async () => {
          await host?.ownership?.then((lock) => lock.close(), () => {});
          if (this.#agents.get(deployment.handle) === opening) this.#agents.delete(deployment.handle);
        });
      }
    })();
    this.#agents.set(deployment.handle, opening);
    return opening;
  }

  async call(
    agent: Agent,
    entry: string,
    input: Record<string, unknown> = {},
    options: {
      context?: InvocationContext;
      override?: Overrides;
      view?: "agent" | "user";
      signal?: AbortSignal;
      caller?: string;
    } = {},
  ) {
    const current = await readConfig(agent.instance);
    if (current.agents[agent.name]?.deployment !== agent.deployment) {
      throw new Error("Deployment authority changed; restart Connector");
    }
    const context = options.context;
    if (
      context &&
      (selectPolicy(current, context).policy !== agent.name ||
        options.view === "user" && !current.agents[agent.name].user?.members.includes(context.member))
    ) throw new Error("Request route or direct-execution authority changed");
    const config = invocationConfig(
      agent,
      { ...context, guild: context?.guild ?? "", directory: agent.directory },
      options.override,
      options.view,
    );
    Object.assign(config, { directory: agent.instance, handle: agent.handle, deployment: agent.deployment });
    if (agent.profileField && config[agent.profileField]) {
      Object.assign(config[agent.profileField] as object, {
        directory: agent.instance,
        handle: agent.handle,
        deployment: agent.deployment,
      });
    }
    const imports: Record<string, string> = Object.create(null);
    for (const [name, documentation] of Object.entries(discordBindings)) {
      const method = name.slice("discord/".length);
      if (Object.values(agent.discord).some((methods) => methods.includes(method as typeof methods[number]))) {
        imports[name] = documentation;
      }
    }
    for (const provider of ["exa", "tinyfish"] as const) {
      if (agent.imports.includes(provider)) Object.assign(imports, webBindings[provider]);
    }
    for (const name of new Set([...Object.keys(agent.peers), ...agent.imports])) {
      if (name === "exa" || name === "tinyfish") continue;
      const parsed = await readConfig(agent.peers[name]?.directory ?? agent.instance);
      const target = parsed.agents[name];
      if (!target) throw new Error(`Imported deployment must be named ${name}`);
      if (target.handle === agent.handle) throw new Error("An agent cannot import itself through Connector");
      await this.open(target);
      for (const [suffix, [, documentation]] of peerBindings) {
        const binding = suffix ? `${name}/${suffix}` : name;
        if (Object.hasOwn(imports, binding)) throw new Error(`Duplicate import binding: ${binding}`);
        imports[binding] = documentation;
      }
    }
    if (["self", "queue"].includes(entry) && context) {
      const expires = this.limits.grant_lifetime_ms ? Date.now() + this.limits.grant_lifetime_ms : null;
      input = {
        ...input,
        deadline: expires === null ? undefined : expires / 1000,
        connector: {
          context,
          deployment: agent.deployment,
          expires,
          publish: true,
          view: options.view ?? "agent",
        },
      };
    }
    if (entry === "resume") input = { ...input, after: this.state(agent.instance).observations(agent.handle) };
    const host = await this.open(agent);
    if (
      ["init", "self", "queue", "resume", "append", "cancel", "resolve", "memory/summarize", "memory/invalidate"]
        .includes(entry) || entry === "world" && input.action === "rewind"
    ) {
      host.ownership ??= (async () => {
        const directory = join(agent.instance, ".agc");
        await Deno.mkdir(directory, { recursive: true, mode: 0o700 });
        const lock = await Deno.open(join(directory, `${agent.name}.lock`), {
          create: true,
          write: true,
          mode: 0o600,
        });
        if (!await lock.tryLock(true)) {
          lock.close();
          throw new Error(`Deployment ${agent.name} is already hosted by another Connector`);
        }
        return lock;
      })();
      await host.ownership;
    }
    return await host.client.call(
      options.caller ?? context?.member ?? agent.handle,
      `owner/${entry}`,
      { ...input, config },
      imports,
      options.signal,
    );
  }

  async authorize(owner: Owner): Promise<z.infer<typeof Origin>> {
    const hosts = await Promise.all(this.#agents.values());
    const host = hosts.find(({ agent }) => agent.handle === owner.handle);
    if (!host) throw new Error("Delivery owner is not hosted");
    const current = await readConfig(host.agent.instance);
    const deployment = current.agents[host.agent.name];
    if (deployment?.deployment !== host.agent.deployment) throw new Error("Deployment grant changed");
    const origin = Origin.parse(
      await this.call(host.agent, "authorize", {
        request: owner.request,
        store: owner.store,
      }, { signal: this.signal }),
    );
    if (
      origin.deployment !== deployment.deployment ||
      selectPolicy(current, origin.context).policy !== deployment.name ||
      origin.view === "user" && !deployment.user?.members.includes(origin.context.member)
    ) throw new Error("Delivery authority changed");
    const credential = await loadCredential(deployment.instance);
    if (credential.application !== origin.context.application) throw new Error("Delivery application changed");
    return origin;
  }

  async api(directory: string) {
    const credential = await loadCredential(directory);
    let api = this.#apis.get(credential.application);
    if (!api) {
      api = new API(new REST({ version: "10", retries: 0 }));
      this.#apis.set(credential.application, api);
    }
    api.rest.setToken(credential.token);
    return api;
  }

  async flush(directory: string) {
    await this.state(directory).flush(await this.api(directory), (owner) => this.authorize(owner));
  }

  async #invoke(agent: Deployment, call: Extract<Message, { type: "call" }>, signal: AbortSignal) {
    const current = await readConfig(agent.instance);
    const source = current.agents[agent.name];
    if (source?.deployment !== agent.deployment) throw new Error("Caller authority changed");
    const [name, suffix = "", ...rest] = call.method.split("/");
    if (rest.length || call.method.endsWith("/")) throw new Error("Unknown binding");
    if (name === "exa" || name === "tinyfish") {
      if (!source.imports.includes(name) || !["search", "fetch"].includes(suffix)) {
        throw new Error("Web binding is not granted");
      }
      return await webRequest(name, suffix, call.params, this.limits, signal);
    }
    if (name === "discord") {
      return await discord(await this.api(source.instance), suffix, call.params, source.discord, signal);
    }
    const binding = peerBindings.get(suffix);
    if (!binding || !source.peers[name] && !source.imports.includes(name)) {
      throw new Error("Agent binding is not granted");
    }
    const peer = source.peers[name];
    const parsed = await readConfig(peer?.directory ?? source.instance);
    const target = parsed.agents[name];
    if (!target) throw new Error(`Imported deployment must be named ${name}`);
    if (target.handle === source.handle) throw new Error("An agent cannot import itself through Connector");
    const reciprocal = parsed.peers[source.name];
    if (peer && (reciprocal?.directory !== source.instance || reciprocal.temporary !== peer.temporary)) {
      throw new Error("Reciprocal peer authority is not granted");
    }
    const host = await this.open(target);
    const [method] = binding;
    if (method === "self") {
      const input = z.strictObject({
        text: z.string().min(1).optional(),
        code: z.string().min(1).optional(),
        persist: z.boolean().default(true),
      }).refine((value) => Number(value.text !== undefined) + Number(value.code !== undefined) === 1).parse(
        call.params,
      );
      if (peer && peer.temporary === input.persist) throw new Error("Peer persistence is not granted");
      if (input.code && peer && (!peer.code || !reciprocal?.code)) throw new Error("Peer code is not granted");
      return await this.call(host.agent, "self", {
        ...input,
        request: crypto.randomUUID(),
        at: new Date().toISOString(),
      }, { caller: call.caller, signal });
    }
    const handle = Handle.parse(call.params);
    if (peer && peer.temporary === handle.persist) throw new Error("Peer persistence is not granted");
    const owner = z.object({ author: z.string() }).parse(
      await this.call(host.agent, "authorize", { ...handle, inspect: true }, { caller: call.caller, signal }),
    );
    if (owner.author !== call.caller) throw new Error("Work belongs to another author");
    if (method === "wait" && handle.persist) await this.call(host.agent, "resume", {}, { caller: call.caller, signal });
    return await this.call(host.agent, method, handle, { caller: call.caller, signal });
  }

  async [Symbol.asyncDispose]() {
    this.#stop.abort();
    const hosts = await Promise.allSettled(this.#agents.values());
    await Promise.all(
      hosts.flatMap((host) => host.status === "fulfilled" ? [host.value.client.close(this.limits.stop_ms)] : []),
    );
  }
}
