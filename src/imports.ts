import { API } from "@discordjs/core/http-only";
import { REST } from "@discordjs/rest";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { ByteSliceStream } from "@std/streams/byte-slice-stream";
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
import { webExports, webRequest } from "./web.ts";
import { loadCredential } from "./discord/credentials.ts";
import { discord, discordExports } from "./discord/capability.ts";
import { render } from "./discord/renderer.ts";
import { DiscordState, type Owner } from "./discord/state.ts";

const Call = z.strictObject({
  target: z.string().min(1),
  method: z.string().min(1),
  arguments: z.array(z.unknown()),
  operation: z.string().min(1),
});
const Origin = Handle.extend({
  context: z.custom<InvocationContext>(),
  deployment: z.string(),
  credentials: z.string(),
  expires: z.number().nullable(),
  publish: z.boolean(),
  view: z.enum(["agent", "user"]),
  at: z.string().optional(),
  caller: z.custom<Owner>().optional(),
});
type Hosted = { agent: Agent; client: LiveAgent; ownership?: Promise<Deno.FsFile> };

export class Imports {
  readonly sessions = new Map<string, Record<string, unknown>>();
  readonly #agents = new Map<string, Promise<Hosted>>();
  readonly #states = new Map<string, DiscordState>();
  readonly #tokens = new Map<string, Promise<Hosted>>();
  readonly #apis = new Map<string, API>();
  readonly #stop = new AbortController();
  readonly #server: Deno.HttpServer<Deno.NetAddr>;

  constructor(readonly limits: Limits) {
    this.#server = Deno.serve(
      { hostname: "127.0.0.1", port: 0, signal: this.signal, onListen() {} },
      async (request) => {
        const source = this.#tokens.get(request.headers.get("authorization")?.replace(/^Bearer /, "") ?? "");
        if (request.method !== "POST" || new URL(request.url).pathname !== "/" || !source) {
          return new Response(null, {
            status: 403,
          });
        }
        try {
          const bytes = await new Response(request.body!.pipeThrough(new ByteSliceStream(0, limits.rpc_bytes + 1)))
            .bytes();
          if (bytes.length > limits.rpc_bytes) throw new Error("Capability request exceeds rpc_bytes");
          const call = Call.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
          const host = await source;
          const origin = await this.authorize(
            { directory: host.agent.instance, name: host.agent.name },
            call.operation,
          );
          const controller = new AbortController();
          const signal = AbortSignal.any([this.signal, controller.signal]);
          const watcher = setInterval(() => {
            void this.authorize({ directory: host.agent.instance, name: host.agent.name }, call.operation)
              .catch((error) => controller.abort(error));
          }, 250);
          try {
            const value = await this.#invoke(host.agent, origin, call, signal);
            await this.authorize({ directory: host.agent.instance, name: host.agent.name }, call.operation);
            const body = JSON.stringify({ value });
            if (new TextEncoder().encode(body).length > limits.rpc_bytes) {
              throw new Error(
                "Capability response exceeds rpc_bytes; effects may have occurred",
              );
            }
            return new Response(body, { headers: { "Content-Type": "application/json" } });
          } finally {
            clearInterval(watcher);
            controller.abort();
          }
        } catch (error) {
          return Response.json({ error: diagnostic(error) });
        }
      },
    );
  }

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
    const key = JSON.stringify([deployment.instance, deployment.name]);
    let opening = this.#agents.get(key);
    if (!opening) {
      const token = crypto.getRandomValues(new Uint8Array(32)).toHex();
      opening = (async () => {
        const client = openAgent(deployment, { url: `http://127.0.0.1:${this.#server.addr.port}/`, token }, (value) => {
          const packet = z.object({ frame: z.unknown(), origin: z.unknown() }).parse(value);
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
          const owner = {
            directory: deployment.instance,
            name: deployment.name,
            store: frame.store,
            request: frame.request,
            context: origin.context,
          };
          this.state(origin.credentials).stage(owner, origin.context.channel, messages, frame.persist, frame.sequence);
          void this.flush(origin.credentials).catch((error) => console.error(formatDiagnostic(diagnostic(error))));
          if (frame.diagnostic) console.error(formatDiagnostic(frame.diagnostic, frame.request));
        });
        let host: Hosted | undefined;
        try {
          await client.ready;
          const config = Object.fromEntries(
            Object.entries(deployment.config).filter(([, value]) => !JSON.stringify(value).includes("${")),
          );
          config.identity = deployment.instance;
          const agent = configureParameters(deployment, await client.call("describe", { config }));
          if (agent.user) {
            const user = Object.fromEntries(
              Object.entries(agent.user.config).filter(([, value]) => !JSON.stringify(value).includes("${")),
            );
            await client.call("describe", { config: { ...user, identity: agent.instance } });
          }
          return host = { agent, client };
        } catch (error) {
          await client.close(this.limits.stop_ms);
          throw error;
        } finally {
          void client.closed.finally(async () => {
            await host?.ownership?.then((lock) => lock.close(), () => {});
            this.#tokens.delete(token);
            if (this.#agents.get(key) === opening) this.#agents.delete(key);
          });
        }
      })();
      this.#agents.set(key, opening);
      this.#tokens.set(token, opening);
    }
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
      caller?: Owner;
    } = {},
  ) {
    const current = await readConfig(agent.instance);
    if (current.agents[agent.name]?.deployment !== agent.deployment) {
      throw new Error("Deployment authority changed; restart Connector");
    }
    const context = options.context;
    if (
      context && !options.caller &&
      (selectPolicy(current, context).policy !== agent.name ||
        options.view === "user" && !current.agents[agent.name].user?.members.includes(context.member))
    ) throw new Error("Request route or direct-execution authority changed");
    const config = invocationConfig(
      agent,
      { ...context, guild: context?.guild ?? "", directory: agent.directory },
      options.override,
      options.view,
    );
    config.identity = agent.instance;
    config.deployment = agent.deployment;
    if (agent.profileField && config[agent.profileField]) {
      Object.assign(config[agent.profileField] as object, { identity: agent.instance, deployment: agent.deployment });
    }
    const imports: Record<string, unknown> = {};
    if (agent.discord) imports.discord = { target: "discord", exports: discordExports };
    for (const name of new Set([...Object.keys(agent.peers), ...agent.imports])) {
      if (["exa", "tinyfish"].includes(name)) {
        if (agent.imports.includes(name)) {
          imports[name] = {
            target: `connector/${name}`,
            exports: webExports[name as keyof typeof webExports],
          };
        }
      } else {
        const parsed = await readConfig(agent.peers[name]?.directory ?? agent.instance);
        const target = parsed.agents[name];
        if (!target) throw new Error(`Imported deployment must be named ${name}`);
        imports[name] = { target: name, ...(await this.open(target)).agent.import };
      }
    }
    if (["self", "queue"].includes(entry) && context && !input.connector) {
      const expires = this.limits.grant_lifetime_ms ? Date.now() + this.limits.grant_lifetime_ms : null;
      input = {
        ...input,
        author: context.member,
        deadline: expires === null ? undefined : expires / 1000,
        connector: {
          context,
          deployment: agent.deployment,
          expires,
          credentials: agent.instance,
          publish: true,
          view: options.view ?? "agent",
        },
      };
    }
    if (entry === "resume") input = { ...input, after: this.state(agent.instance).observations(agent.name) };
    const host = await this.open(agent);
    if (
      ["init", "self", "queue", "resume", "append", "cancel", "resolve", "memory/summarize", "memory/invalidate"]
        .includes(entry) || entry === "world" && input.action === "rewind"
    ) {
      host.ownership ??= (async () => {
        const directory = join(agent.instance, ".agc");
        await Deno.mkdir(directory, { recursive: true, mode: 0o700 });
        const lock = await Deno.open(join(directory, `${agent.name}.lock`), { create: true, write: true, mode: 0o600 });
        if (!await lock.tryLock(true)) {
          lock.close();
          throw new Error(`Deployment ${agent.name} is already hosted by another Connector`);
        }
        return lock;
      })();
      await host.ownership;
    }
    return await host.client.call(entry, { input, config, imports }, options.signal);
  }

  async authorize(
    owner: Pick<Owner, "directory" | "name"> & Partial<Owner>,
    operation?: string,
  ): Promise<z.infer<typeof Origin>> {
    const current = await readConfig(owner.directory);
    const deployment = current.agents[owner.name];
    if (!deployment) throw new Error("Deployment grant revoked");
    const host = await this.open(deployment);
    if (host.agent.deployment !== deployment.deployment) throw new Error("Deployment authority changed");
    const origin = Origin.parse(
      await host.client.call("authorize", {
        input: operation ? { operation } : { request: owner.request, store: owner.store },
      }, this.signal),
    );
    if (origin.deployment !== deployment.deployment) throw new Error("Request authority changed");
    if (origin.caller) await this.authorize(origin.caller);
    else if (
      selectPolicy(current, origin.context).policy !== deployment.name ||
      origin.view === "user" && !deployment.user?.members.includes(origin.context.member)
    ) {
      throw new Error("Request route or direct-execution authority changed");
    }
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

  async #invoke(agent: Agent, origin: z.infer<typeof Origin>, call: z.infer<typeof Call>, signal: AbortSignal) {
    const { target, method, arguments: args, operation } = call;
    const caller = {
      directory: agent.instance,
      name: agent.name,
      store: origin.store,
      request: origin.request,
      context: origin.context,
    };
    if (target === "connector/exa" || target === "connector/tinyfish") {
      const provider = target.slice("connector/".length) as "exa" | "tinyfish";
      if (!agent.imports.includes(provider) || args.length !== 1) throw new Error("Web import is not granted");
      return await webRequest(provider, method, args[0], this.limits, signal);
    }
    if (target === "discord") {
      if (!agent.discord) throw new Error("Discord import is not granted");
      const credential = await loadCredential(origin.credentials);
      if (credential.application !== origin.context.application) throw new Error("Capability application changed");
      const states = [this.state(origin.credentials)];
      for (const peer of Object.values(agent.peers)) states.push(this.state(peer.directory));
      return await discord(
        await this.api(origin.credentials),
        caller,
        method,
        args,
        this.state(origin.credentials),
        states,
        origin.persist,
        signal,
        operation,
        (owner) => this.authorize(owner),
      );
    }
    if (!agent.peers[target] && !agent.imports.includes(target)) throw new Error("Agent import is not granted");
    const peer = agent.peers[target];
    if (peer && peer.temporary === origin.persist) throw new Error("Peer delegation cannot change persistence");
    const parsed = await readConfig(peer?.directory ?? agent.instance);
    const deployment = parsed.agents[target];
    if (!deployment) throw new Error(`Imported deployment must be named ${target}`);
    const host = await this.open(deployment);
    if (!Object.hasOwn(host.agent.import.exports, method)) throw new Error("Imported operation is not advertised");
    const reciprocal = Object.values(parsed.peers).find((item) => item.directory === agent.instance);
    if (peer && (!reciprocal || reciprocal.temporary !== peer.temporary)) {
      throw new Error("Reciprocal peer authority is not granted");
    }
    const session = origin.persist
      ? undefined
      : createHash("sha256").update(JSON.stringify([origin.store, origin.request, target])).digest("hex");
    const credentials = origin.persist ? deployment.instance : origin.credentials;
    const identity = await loadCredential(credentials);
    const context = { ...origin.context, policy: target, application: identity.application, member: identity.bot };
    if (method === "self" || method === "queue") {
      if (args.length !== 1) throw new Error("Expected one work request");
      const input = z.strictObject({ text: z.string().min(1).optional(), code: z.string().min(1).optional() })
        .refine((value) => Number(value.text !== undefined) + Number(value.code !== undefined) === 1).parse(args[0]);
      if (input.code && peer && (!peer.code || !reciprocal?.code)) {
        throw new Error("Peer code execution is not granted");
      }
      const request = createHash("sha256").update(JSON.stringify([origin.store, origin.request, operation, target]))
        .digest("hex");
      const admitted = await this.call(host.agent, method, {
        ...input,
        request,
        session,
        persist: origin.persist,
        author: identity.bot,
        at: origin.at,
        deadline: origin.expires === null ? undefined : origin.expires / 1000,
        connector: {
          context,
          caller,
          deployment: deployment.deployment,
          expires: origin.expires,
          credentials,
          publish: false,
          view: "agent",
        },
      }, { context, caller, signal });
      return admitted;
    }
    if (["status", "wait", "cancel"].includes(method)) {
      if (args.length !== 1) throw new Error("Expected one work handle");
      const handle = Handle.parse(args[0]);
      const source = Origin.parse(
        await this.call(host.agent, "authorize", { ...handle, inspect: true }, { context, caller, signal }),
      );
      if (
        source.caller?.directory !== agent.instance || source.caller.request !== origin.request ||
        source.caller.store !== origin.store
      ) throw new Error("Imported work belongs to another caller");
      if (method === "wait" && handle.persist) {
        await this.call(host.agent, "resume", {}, { context: source.context, caller, signal });
      }
      return await this.call(host.agent, method, handle, { context: source.context, caller, signal });
    }
    if (args.length > (method === "memory/summarize" ? 3 : 1) || method === "append" && args.length !== 1) {
      throw new Error("Invalid imported operation arguments");
    }
    const input = method === "memory/summarize"
      ? { start: args[0], end: args[1], text: args[2] }
      : method === "append"
      ? { records: args[0], persist: origin.persist }
      : { point: args[0] };
    return await this.call(host.agent, method, { ...input, session, persist: origin.persist }, {
      context,
      caller,
      signal,
    });
  }

  async [Symbol.asyncDispose]() {
    this.#stop.abort();
    const hosts = await Promise.allSettled(this.#agents.values());
    await Promise.all(
      hosts.flatMap((host) => host.status === "fulfilled" ? [host.value.client.close(this.limits.stop_ms)] : []),
    );
    await this.#server.finished;
  }
}
