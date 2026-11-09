import { API } from "@discordjs/core/http-only";
import { REST } from "@discordjs/rest";
import { createHash } from "node:crypto";
import { addAbortListener } from "node:events";
import { ByteSliceStream } from "@std/streams/byte-slice-stream";
import { MessageFlags } from "discord-api-types/v10";
import { z } from "zod";
import { type ConnectorConfig, readConfig } from "./config.ts";
import { AgentError, diagnostic, formatDiagnostic, Outcome, runAgent } from "./agent.ts";
import { configureInstance } from "./instance.ts";
import { loadCredential } from "./discord/credentials.ts";
import { discord } from "./discord/capability.ts";
import { deriveThreadTitle, splitDiscordMessages } from "./discord/format.ts";
import { type Request, Store } from "./store.ts";

const Id = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const Call = z.strictObject({
  target: z.string().min(1),
  method: z.string().min(1),
  arguments: z.array(z.unknown()),
  operation: z.string().min(1),
});
type Execution = { root: Promise<z.infer<typeof Outcome>>; closed: Promise<void> };
type Observation = {
  store: Store;
  id: string;
  admission?: Request;
  abort: boolean;
  controller: AbortController;
  signal: AbortSignal;
  execution?: Execution;
  [Symbol.dispose](): void;
};

export class Runtime {
  readonly sessions = new Map<string, Record<string, unknown>>();
  readonly #stores = new Map<string, Store>();
  readonly #observations = new Map<string, Observation>();
  readonly #retryAt = new Map<string, number>();
  readonly #workers = new Map<string, Deno.ChildProcess>();
  readonly #scopes = new Map<string, { store: Store; id: string; credentials: string }>();
  readonly #discord = new Map<string, API>();
  readonly #server: Deno.HttpServer<Deno.NetAddr>;
  readonly #stop = new AbortController();
  #timer?: ReturnType<typeof setInterval>;

  constructor(readonly config: ConnectorConfig, readonly api: API) {
    this.#discord.set(config.identity.application, api);
    this.#server = Deno.serve(
      { hostname: "127.0.0.1", port: 0, signal: this.#stop.signal, onListen() {} },
      async (request) => {
        const scope = this.#scopes.get(request.headers.get("authorization")?.replace(/^Bearer /, "") ?? "");
        if (request.method !== "POST" || new URL(request.url).pathname !== "/" || !scope) {
          return new Response(null, { status: 403 });
        }
        const limit = scope.store.config.limits.rpc_bytes;
        try {
          const bytes = await new Response(request.body!.pipeThrough(new ByteSliceStream(0, limit + 1))).bytes();
          if (bytes.length > limit) throw new Error("Capability request exceeds rpc_bytes");
          const call = Call.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
          const value = await this.#invoke(scope.store, scope.id, scope.credentials, call);
          const body = JSON.stringify({ value });
          if (new TextEncoder().encode(body).length > limit) {
            throw new Error("Capability response exceeds rpc_bytes; effects may have occurred");
          }
          return new Response(body, { headers: { "Content-Type": "application/json" } });
        } catch (error) {
          return Response.json({ error: diagnostic(error) });
        }
      },
    );
  }

  store(config: Store["config"], persistent: boolean): Store {
    const key = JSON.stringify([config.directory, persistent]);
    let store = this.#stores.get(key);
    if (!store) {
      store = new Store(config, persistent);
      this.#stores.set(key, store);
    }
    return store;
  }

  run() {
    for (const persistent of [true, false]) {
      this.store(this.config, persistent).addEventListener("delivery", this.flush);
    }
    this.#timer = setInterval(() => {
      this.drain();
      this.flush();
    }, 250);
  }

  observing(store: Store, id: string, abort = false): boolean {
    return this.#observations.has(JSON.stringify([store.config.directory, store.persistent, id, abort]));
  }

  observe(
    request: string | Request,
    abort = false,
    timeout = this.config.limits.observation_ms,
    store = this.store(this.config, true),
  ) {
    const admission = typeof request === "string" ? undefined : request;
    const id = typeof request === "string" ? request : request.id;
    const key = JSON.stringify([store.config.directory, store.persistent, id, abort]);
    this.#observations.get(key)?.controller.abort();
    if (
      !abort && !admission?.context.caller &&
      [...this.#observations.values()].filter((item) =>
          item.store.config.directory === store.config.directory && !item.admission?.context.caller &&
          !item.abort && !item.controller.signal.aborted &&
          !item.store.last(item.id, "application_accepted")
        ).length >= store.config.concurrency
    ) return;
    const controller = new AbortController();
    const observation: Observation = {
      store,
      id,
      admission,
      abort,
      controller,
      signal: AbortSignal.any([
        this.#stop.signal,
        controller.signal,
        ...(timeout ? [AbortSignal.timeout(timeout)] : []),
      ]),
      [Symbol.dispose]: () => {
        if (this.#observations.get(key) === observation) this.#observations.delete(key);
        this.drain();
      },
    };
    this.#observations.set(key, observation);
    return observation;
  }

  drain = () => {
    if (this.#timer === undefined || this.#stop.signal.aborted) return;
    const pending = new Set<string>();
    for (const persistent of [true, false]) {
      const store = this.store(this.config, persistent);
      for (const admission of store.open()) {
        const key = JSON.stringify([store.config.directory, persistent, admission.id]);
        pending.add(key);
        if (admission.abort) {
          this.#observations.get(JSON.stringify([store.config.directory, persistent, admission.id, false]))
            ?.controller.abort();
          if (admission.facts.failure?.stage === "request.abort") continue;
        }
        if (Date.now() < (this.#retryAt.get(key) ?? 0) || this.observing(store, admission.id, admission.abort)) {
          continue;
        }
        this.execute(store, admission, admission.abort);
      }
    }
    for (const key of this.#retryAt.keys()) if (!pending.has(key)) this.#retryAt.delete(key);
  };

  flush = () => {
    if (!this.#stop.signal.aborted) {
      void Promise.all([true, false].map((persistent) => this.store(this.config, persistent).flush(this.api)))
        .catch((error) => console.error(formatDiagnostic(diagnostic(error))));
    }
  };

  execute(
    store: Store,
    admission: Request,
    abort = false,
    credentials = store.config.directory,
  ): Execution | undefined {
    const key = JSON.stringify([store.config.directory, store.persistent, admission.id, abort]);
    const active = this.#observations.get(key)?.execution;
    if (active) return active;
    const observing = this.observe(
      admission,
      abort,
      abort ? store.config.limits.stop_ms : admission.context.caller ? 0 : store.config.limits.observation_ms,
      store,
    );
    if (!observing) return;
    const root = Promise.withResolvers<z.infer<typeof Outcome>>();
    void root.promise.catch(() => {});
    const closed = this.#execute(store, admission, observing.signal, abort, credentials, root)
      .catch((error) => {
        root.reject(error);
        console.error(formatDiagnostic(diagnostic(error)));
      }).finally(() => {
        if (store.config.directory === this.config.directory) {
          this.#retryAt.set(
            JSON.stringify([store.config.directory, store.persistent, admission.id]),
            Date.now() + 1000,
          );
        }
        observing[Symbol.dispose]();
      });
    return observing.execution = { root: root.promise, closed };
  }

  #grant(store: Store, id: string, credentials: string) {
    const token = crypto.getRandomValues(new Uint8Array(32)).toHex();
    this.#scopes.set(token, { store, id, credentials });
    return {
      url: `http://127.0.0.1:${this.#server.addr.port}/`,
      token,
      [Symbol.dispose]: () => this.#scopes.delete(token),
    };
  }

  async [Symbol.asyncDispose]() {
    clearInterval(this.#timer);
    this.#stop.abort();
    await this.#server.finished;
    await Promise.all([...this.#observations.values()].map((item) => item.execution?.closed));
    for (const store of this.#stores.values()) store[Symbol.dispose]();
  }

  async #authorizeCaller(origin: Request) {
    const caller = origin.context.caller;
    if (!caller) return;
    const current = await readConfig(caller.agent);
    const owner = origin.persistent
      ? this.store(current, true)
      : this.#stores.get(JSON.stringify([current.directory, false]));
    if (!owner) throw new Error("Peer owner is unavailable");
    owner.authorize(caller.request, true, current);
  }

  async #execute(
    store: Store,
    admission: Request,
    signal: AbortSignal,
    abort: boolean,
    credentials: string,
    root: PromiseWithResolvers<z.infer<typeof Outcome>>,
  ) {
    let stage = abort ? "request.abort" : "message.prepare";
    const context = { ...store.context(admission) };
    const config = store.config;
    const policy = config.agents[context.policy];
    const peer = !!context.caller;
    const typing = new AbortController();
    try {
      signal.throwIfAborted();
      if (abort && !admission.facts.invocation_attempted) {
        store.event(admission.id, "cancelled");
        return;
      }
      const current = await readConfig(config.directory);
      store.authorize(admission.id, false, current);
      const invocation = { agent: policy, context, override: admission.overrides, view: admission.source.view, signal };
      if (abort && !admission.persistent) {
        const worker = this.#workers.get(JSON.stringify([config.directory, admission.id]));
        if (!worker) throw new Error("Temporary worker is unavailable; execution cannot be reattached or reconciled.");
        worker.kill("SIGTERM");
        await worker.status;
        store.event(admission.id, "cancelled", { state: "cancelled" });
        return;
      }
      if (abort) {
        const receipt = z.object({ script: Id.nullable(), state: z.enum(["cancelled", "completed"]) }).parse(
          await runAgent({
            ...invocation,
            input: { request: admission.id, reason: "requested by the caller" },
            entry: "abort",
          }).result,
        );
        store.event(admission.id, "cancelled", receipt);
        return;
      }
      if (!admission.facts.invocation_attempted) store.prepare(admission.id);
      await this.#authorizeCaller(admission);
      const input = JSON.parse(admission.input);
      if (!peer && admission.source.createThread && !admission.facts.thread_ready) {
        const source = await this.api.channels.getMessage(admission.context.channel, admission.context.message);
        if (source.flags && source.flags & MessageFlags.HasThread) {
          const thread = await this.api.channels.get(source.id);
          if (!("parent_id" in thread) || thread.parent_id !== admission.context.channel) {
            throw new Error("Existing message thread is unavailable.");
          }
          context.channel = thread.id;
        } else {
          if (admission.facts.thread_attempt) throw new Error("AMBIGUOUS thread creation: inspect before retrying.");
          store.event(admission.id, "thread_attempt");
          context.channel = (await this.api.channels.createThread(
            admission.context.channel,
            {
              name: deriveThreadTitle(input.text ?? input.code),
              auto_archive_duration: 60,
            },
            source.id,
            { reason: "Agent Connector request", signal },
          )).id;
        }
        store.event(admission.id, "thread_ready", { channel: context.channel });
      }
      if (!peer && admission.source.createThread) {
        const session = JSON.stringify([context.application, context.policy, context.member, context.channel]);
        if (!this.sessions.has(session)) this.sessions.set(session, { ...admission.source.preferences });
      }
      if (!peer && admission.persistent && !admission.facts.invocation_attempted) {
        const lane = JSON.stringify([context.policy, context.member, context.channel]);
        const cursor = store.cursor(lane);
        const page = (await this.api.channels.getMessages(context.channel, {
          limit: Math.min(100, config.limits.pending_requests),
        }, { signal })).sort((a, b) => BigInt(a.id) < BigInt(b.id) ? -1 : 1);
        const known = store.known(page.map((message) => message.id), context);
        const records = page.filter((message) =>
          message.id !== context.message && cursor !== undefined && BigInt(message.id) > BigInt(cursor) &&
          !known.has(message.id) && message.content
        ).map((message) => ({
          key: `message:${context.application}:${message.id}:${
            message.edited_timestamp ? Date.parse(message.edited_timestamp) : 0
          }`,
          author: message.author.id,
          at: new Date(message.edited_timestamp ?? message.timestamp).toISOString(),
          text: message.content,
        }));
        for (const item of store.unattached(admission.id)) {
          records.push({
            key: `request:${item.id}`,
            author: item.context.member,
            at: JSON.parse(item.input).at,
            text: `[Interrupted input; not proof of execution]\n${item.input}`,
          });
        }
        if (records.length) {
          const receipt = z.object({ events: z.array(Id) }).parse(
            await runAgent({ agent: policy, context, entry: "record", input: { records }, signal }).result,
          );
          if (receipt.events.length !== records.length) throw new Error("Invalid context receipt");
        }
        const head = page.at(-1)?.id ?? context.message;
        store.advance(lane, BigInt(head) > BigInt(context.message) ? head : context.message);
      }
      stage = "request.ready";
      signal.throwIfAborted();
      if (store.last(admission.id, "abort_requested")) {
        throw new AgentError("RequestAborted", "Request interruption requested");
      }
      stage = "request.observe";
      if (!peer && !admission.facts.invocation_attempted) {
        void this.api.channels.showTyping(context.channel, {
          signal: AbortSignal.any([signal, typing.signal, AbortSignal.timeout(2000)]),
        }).catch(() => {});
      }
      if (!admission.persistent && admission.facts.invocation_attempted) {
        throw new Error("Temporary execution cannot be reattached");
      }
      store.event(admission.id, "invocation_attempted");
      const source = runAgent({
        ...invocation,
        input: admission.facts.application_accepted ? { request: admission.id } : input,
        after: store.sequence(admission.id),
        store: admission.facts.application_accepted?.store,
        expires: admission.grantExpiresAt,
        capability: this.#grant(store, admission.id, credentials),
        observe: (event) => {
          if (event.type === "stderr") {
            if (Deno.args.includes("--debug")) console.error(event.text);
            return;
          }
          stage = "message.stage";
          const value = store.present(admission.id, event.value, !peer);
          if (value && "state" in value) root.resolve(value);
          if (value && "diagnostic" in value && value.diagnostic) {
            console.error(
              formatDiagnostic(
                value.diagnostic,
                admission.id,
                `execution event=${value.sequence} owner=${value.script ?? value.root} kind=${value.kind}`,
              ),
            );
          }
          stage = "request.observe";
        },
      });
      if (!admission.persistent) {
        const key = JSON.stringify([config.directory, admission.id]);
        this.#workers.set(key, source.process);
        void source.process.status.finally(() => {
          if (this.#workers.get(key) === source.process) this.#workers.delete(key);
        });
      }
      const outcome = store.outcome(admission.id, await source.result);
      root.resolve(outcome);
      store.event(admission.id, "delivered");
    } catch (error) {
      root.reject(error);
      const timeout = signal.aborted && signal.reason?.name === "TimeoutError";
      if (
        signal.aborted && !timeout || !abort &&
          (store.last(admission.id, "abort_requested") || store.last(admission.id, "failure"))
      ) return;
      const failure = diagnostic(error);
      store.event(admission.id, "diagnostic", { ...failure, level: "error", context: { ...failure.context, stage } });
      if (
        !abort && (timeout && store.last(admission.id, "invocation_attempted") ||
          admission.persistent && stage === "request.observe" &&
            ["ProcessFailure", "CapabilityOwnerLost"].includes(failure.code))
      ) {
        store.event(admission.id, "observation_detached");
        if (!admission.persistent) store.event(admission.id, "observation_lost");
        if (!timeout || Deno.args.includes("--debug")) console.error(formatDiagnostic(failure, admission.id, stage));
        return;
      }
      store.event(admission.id, "failure", { ...failure, stage });
      console.error(formatDiagnostic(failure, admission.id, stage));
      if (!admission.persistent && (abort || admission.facts.invocation_attempted)) {
        store.event(admission.id, "observation_lost");
      }
      if (!abort && !peer) {
        store.stage(
          admission.id,
          splitDiscordMessages(JSON.stringify({ error: failure }, null, 2), 1800, "json").map((part, index) => ({
            key: `${admission.id}:failure:${index}`,
            content: `${part.content}\n-# incident ${admission.id}`,
            persistent: admission.persistent,
          })),
          context.channel,
        );
      }
    } finally {
      typing.abort();
    }
  }

  async #invoke(store: Store, id: string, credentials: string, call: z.infer<typeof Call>) {
    const directory = store.config.directory;
    const config = await readConfig(directory);
    const origin = store.authorize(id, true, config);
    await this.#authorizeCaller(origin);
    const context = origin.context;
    const policy = config.agents[context.policy];
    const { target, method: name, arguments: args, operation } = call;
    const provider = target === "connector/exa" ? "exa" : target === "connector/tinyfish" ? "tinyfish" : undefined;
    if (
      args.length !== 1 ||
      (provider
        ? !["search", "fetch"].includes(name)
        : target === "discord"
        ? !["invoke", "receipt"].includes(name)
        : !["self", "status"].includes(name)) ||
      (provider
        ? !policy.imports.includes(provider)
        : target === "discord"
        ? !policy.discord
        : !Object.hasOwn(config.peers, target))
    ) {
      throw new Error("Capability is not permitted");
    }
    const controller = new AbortController();
    const signal = AbortSignal.any([
      this.#stop.signal,
      controller.signal,
      ...(origin.grantExpiresAt === null ? [] : [AbortSignal.timeout(Math.max(1, origin.grantExpiresAt - Date.now()))]),
    ]);
    const watcher = setInterval(() => {
      try {
        store.authorize(id);
      } catch {
        controller.abort();
      }
    }, 250);
    try {
      let value: unknown;
      if (provider) {
        const { webRequest } = await import("./web.ts");
        value = await webRequest(provider, name, args[0], config.limits, signal);
      } else if (target === "discord" && name === "receipt") {
        value = store.receipt(id, z.string().min(1).parse(args[0]));
      } else if (target === "discord") {
        const credential = await loadCredential(credentials);
        if (credential.application !== context.application) throw new Error("Capability application changed");
        let api = this.#discord.get(credential.application);
        if (!api) {
          api = new API(new REST({ version: "10", retries: 0 }));
          this.#discord.set(credential.application, api);
        }
        api.rest.setToken(credential.token);
        value = await discord(api, origin, args[0], store, signal, operation, config.peers);
      } else {
        const peer = config.peers[target];
        if (peer.temporary === origin.persistent) throw new Error("Peer delegation cannot change persistence");
        const path = await Deno.realPath(peer.directory);
        let targetStore = this.#stores.get(JSON.stringify([path, origin.persistent]));
        if (name === "status" && !origin.persistent && !targetStore) throw new Error("Temporary peer session was lost");
        const parsed = await readConfig(path);
        const entries = Object.entries(parsed.agents);
        if (entries.length !== 1) throw new Error("Peer invocation requires one target deployment");
        const [policy, deployment] = entries[0];
        const reciprocal = Object.values(parsed.peers).find((peer) => peer.directory === directory);
        if (!reciprocal || reciprocal.temporary !== peer.temporary) {
          throw new Error("Reciprocal peer authority is not granted");
        }
        const cached = targetStore?.config.agents[policy];
        const configured = cached?.deployment === deployment.deployment && "parameters" in cached
          ? { ...parsed, agents: targetStore!.config.agents }
          : await configureInstance(parsed, signal);
        targetStore ??= this.store(configured, origin.persistent);
        targetStore.config = configured;
        const agent = configured.agents[policy];
        const original = name === "status" ? z.string().min(1).parse(args[0]) : operation;
        const request = createHash("sha256").update(JSON.stringify([id, original, target])).digest("hex");
        if (name === "self") {
          const input = z.strictObject({ text: z.string().min(1).optional(), code: z.string().min(1).optional() })
            .refine((input) => [input.text, input.code].filter((value) => value !== undefined).length === 1).parse(
              args[0],
            );
          if (input.code && (!peer.code || !reciprocal.code)) throw new Error("Peer code execution is not granted");
          const credential = await loadCredential(credentials);
          const identity = origin.persistent ? await loadCredential(path) : credential;
          targetStore.admit({
            id: request,
            context: {
              ...context,
              application: identity.application,
              policy,
              member: credential.bot,
              caller: { agent: directory, request: id },
            },
            input: { ...input, persist: origin.persistent },
            source: { view: "agent", replace: false, createThread: false },
          }, `peer:${request}`);
        }
        if (!targetStore.request(request)) value = { state: "unknown" };
        else {
          const admission = targetStore.authorize(request, false, configured);
          if (admission.context.caller?.agent !== directory || admission.context.caller.request !== id) {
            throw new Error("Peer execution belongs to a different caller");
          }
          if (name === "status") {
            value = origin.persistent && admission.facts.application_accepted
              ? await runAgent({
                agent,
                context: admission.context,
                entry: "status",
                input: { request, store: admission.facts.application_accepted.store },
                signal,
              }).result
              : targetStore.last(request, "outcome") ?? { state: "pending" };
          } else {
            const completed = targetStore.last<z.infer<typeof Outcome>>(request, "outcome");
            if (completed) value = { agent: path, request, persist: origin.persistent, ...completed };
            else {
              const observation = this.execute(targetStore, admission, false, origin.persistent ? path : credentials)!;
              signal.throwIfAborted();
              const stopped = Promise.withResolvers<never>();
              using _cancellation = addAbortListener(signal, () => stopped.reject(signal.reason));
              value = {
                agent: path,
                request,
                persist: origin.persistent,
                ...await Promise.race([observation.root, stopped.promise]),
              };
            }
          }
        }
      }
      store.authorize(id, true, await readConfig(directory));
      return value;
    } finally {
      clearInterval(watcher);
      controller.abort();
    }
  }
}
