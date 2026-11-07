import { API } from "@discordjs/core/http-only";
import { REST } from "@discordjs/rest";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { ByteSliceStream } from "@std/streams/byte-slice-stream";
import { z } from "zod";
import { parseConfig } from "./config.ts";
import { diagnostic, Outcome, runAgent } from "./agent.ts";
import { configureInstance } from "./instance.ts";
import { loadCredential } from "./discord/credentials.ts";
import { discord } from "./discord/capability.ts";
import { Store } from "./store.ts";

const Call = z.strictObject({
  target: z.string().min(1),
  method: z.string().min(1),
  arguments: z.array(z.unknown()),
  operation: z.string().min(1),
});

export class Capabilities {
  readonly #scopes = new Map<string, { store: Store; id: string; credentials: string }>();
  readonly #owners = new Map<string, Store>();
  readonly #peers = new Map<string, Store>();
  readonly #discord = new Map<string, API>();
  readonly #server: Deno.HttpServer<Deno.NetAddr>;
  readonly #stop = new AbortController();
  readonly #workers = new Set<Promise<void>>();

  constructor(application: string, api: API) {
    this.#discord.set(application, api);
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
          const value = await this.invoke(scope.store, scope.id, scope.credentials, call);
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

  grant(store: Store, id: string, credentials: string) {
    const token = crypto.getRandomValues(new Uint8Array(32)).toHex();
    const scopes = this.#scopes;
    const owners = this.#owners;
    return {
      url: `http://127.0.0.1:${this.#server.addr.port}/`,
      get token() {
        scopes.set(token, { store, id, credentials });
        owners.set(`${store.config.directory}/${id}`, store);
        return token;
      },
      [Symbol.dispose]: () => {
        this.#scopes.delete(token);
      },
    };
  }

  async [Symbol.asyncDispose]() {
    this.#stop.abort();
    await this.#server.finished;
    await Promise.all(this.#workers);
    for (const store of this.#peers.values()) store[Symbol.dispose]();
  }

  private async invoke(
    store: Store,
    id: string,
    credentials: string,
    call: z.infer<typeof Call>,
  ) {
    const directory = store.config.directory;
    const config = parseConfig(await Deno.readTextFile(join(directory, "ac.yaml")), directory);
    const origin = store.authorize(id, true, config);
    const context = origin.context;
    using callerStore = context.caller && origin.persistent
      ? new Store(
        parseConfig(await Deno.readTextFile(join(context.caller.agent, "ac.yaml")), context.caller.agent),
        true,
      )
      : null;
    if (context.caller) {
      const caller = origin.persistent
        ? callerStore
        : this.#owners.get(`${context.caller.agent}/${context.caller.request}`);
      if (!caller) throw new Error("Peer owner is unavailable");
      const current = parseConfig(
        await Deno.readTextFile(join(caller.config.directory, "ac.yaml")),
        caller.config.directory,
      );
      caller.authorize(context.caller.request, true, current);
    }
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
    ) throw new Error("Capability is not permitted");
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
        value = await discord(
          api,
          origin,
          args[0],
          store,
          signal,
          operation,
          config.peers,
        );
      } else {
        const peer = config.peers[target];
        if (peer.temporary === origin.persistent) throw new Error("Peer delegation cannot change persistence");
        const path = await Deno.realPath(peer.directory);
        const key = JSON.stringify([path, origin.persistent]);
        let targetStore = this.#peers.get(key);
        if (name === "status" && !origin.persistent && !targetStore) throw new Error("Temporary peer session was lost");
        const parsed = parseConfig(await Deno.readTextFile(join(path, "ac.yaml")), path);
        const entries = Object.entries(parsed.agents);
        if (entries.length !== 1) throw new Error("Peer invocation requires one target deployment");
        const [policy, deployment] = entries[0];
        const reciprocal = Object.values(parsed.peers).find((peer) => peer.directory === directory);
        if (!reciprocal || reciprocal.temporary !== peer.temporary) {
          throw new Error("Reciprocal peer authority is not granted");
        }
        const configured = targetStore?.config.agents[policy]?.deployment === deployment.deployment
          ? { ...parsed, agents: targetStore.config.agents }
          : await configureInstance(parsed, signal);
        const agent = configured.agents[policy];
        if (!targetStore) {
          targetStore = new Store(configured, origin.persistent);
          this.#peers.set(key, targetStore);
        }
        targetStore.config = configured;
        if (name === "status") {
          const original = z.string().min(1).parse(args[0]);
          const request = createHash("sha256").update(JSON.stringify([id, original, target])).digest("hex");
          const recorded = targetStore.request(request);
          if (!recorded) value = { state: "unknown" };
          else {
            const admission = targetStore.authorize(request, false, configured);
            if (admission.context.caller?.agent !== directory || admission.context.caller.request !== id) {
              throw new Error("Peer execution belongs to a different caller");
            }
            value = origin.persistent && admission.facts.application_accepted
              ? await runAgent({
                agent,
                context: admission.context,
                entry: "status",
                input: { request, store: admission.facts.application_accepted.store },
                signal,
              })
              : targetStore.last(request, "outcome") ?? { state: "pending" };
          }
        } else {
          const input = z.strictObject({
            text: z.string().min(1).optional(),
            code: z.string().min(1).optional(),
          })
            .refine((input) => [input.text, input.code].filter((value) => value !== undefined).length === 1)
            .parse(args[0]);
          if (input.code && (!peer.code || !reciprocal.code)) {
            throw new Error("Peer code execution is not granted");
          }
          const credential = await loadCredential(credentials);
          const identity = origin.persistent ? await loadCredential(path) : credential;
          const request = createHash("sha256").update(JSON.stringify([id, operation, target])).digest("hex");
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
          const admission = targetStore.authorize(request, false, configured);
          const completed = targetStore.last<z.infer<typeof Outcome>>(request, "outcome");
          if (completed) value = { agent: path, request, persist: origin.persistent, ...completed };
          else {
            if (admission.facts.invocation_attempted && !origin.persistent) {
              throw new Error("Temporary peer execution cannot be reattached");
            }
            targetStore.event(request, "invocation_attempted");
            const returned = Promise.withResolvers<z.infer<typeof Outcome>>();
            const ledger = targetStore;
            const worker = runAgent({
              agent,
              context: admission.context,
              input: admission.facts.application_accepted ? { request } : JSON.parse(admission.input),
              store: admission.facts.application_accepted?.store,
              request,
              capability: this.grant(ledger, request, origin.persistent ? path : credentials),
              signal: this.#stop.signal,
              expires: admission.grantExpiresAt,
              observe: (event) => {
                if (event.type !== "output" || !event.value || typeof event.value !== "object") return;
                if ("type" in event.value && ["admission", "outcome"].includes(String(event.value.type))) {
                  ledger.present(request, event.value);
                  if (event.value.type === "outcome") returned.resolve(Outcome.parse(event.value));
                }
              },
            }).then((result) => {
              const outcome = Outcome.parse(result);
              const accepted = ledger.request(request)?.facts.application_accepted;
              if (!accepted || accepted.task !== outcome.script || accepted.store !== outcome.store) {
                throw new Error("Peer outcome does not match admission");
              }
              returned.resolve(outcome);
              if (!origin.persistent) ledger.event(request, "outcome", outcome);
              ledger.event(request, "delivered");
            }).catch((error) => {
              returned.reject(error);
              if (this.#stop.signal.aborted) return;
              const failure = diagnostic(error);
              ledger.event(request, "diagnostic", { ...failure, level: "error" });
              if (origin.persistent && ["ProcessFailure", "CapabilityOwnerLost"].includes(failure.code)) {
                ledger.event(request, "observation_detached");
              } else ledger.event(request, "failure", { stage: "request.observe", code: failure.code }, failure);
              console.error(error);
            }).finally(() => this.#workers.delete(worker));
            this.#workers.add(worker);
            const stopped = Promise.withResolvers<never>();
            const abort = () => stopped.reject(signal.reason);
            signal.addEventListener("abort", abort, { once: true });
            try {
              if (signal.aborted) abort();
              value = {
                agent: path,
                request,
                persist: origin.persistent,
                ...await Promise.race([returned.promise, stopped.promise]),
              };
            } finally {
              signal.removeEventListener("abort", abort);
            }
          }
        }
      }
      store.authorize(id, true, parseConfig(await Deno.readTextFile(join(directory, "ac.yaml")), directory));
      return value;
    } finally {
      clearInterval(watcher);
      controller.abort();
    }
  }
}
