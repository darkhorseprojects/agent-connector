import { AgentError, serveImport } from "@darkhorseprojects/portable-agents";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import { parseConfig } from "./config.ts";
import { Outcome, runAgent } from "./agent.ts";
import { configureInstance } from "./instance.ts";
import { loadCredential } from "./discord/credentials.ts";
import { Store } from "./store.ts";

export async function importModule(directory: string, id: string, target: string, credentialDirectory: string) {
  const config = parseConfig(await Deno.readTextFile(join(directory, "ac.yaml")), directory);
  using store = new Store(config);
  await serveImport(
    Deno.stdin.readable,
    Deno.stdout.writable,
    config.limits.rpc_bytes,
    async (name, args, operation) => {
      const origin = store.authorize(id);
      const context = origin.context;
      const policy = config.agents[context.policy];
      const provider = target === "connector/exa" ? "exa" : target === "connector/tinyfish" ? "tinyfish" : undefined;
      if (
        (provider ? !["search", "fetch"].includes(name) : name !== (target === "discord" ? "invoke" : "self")) ||
        args.length !== 1 ||
        !operation || !/^\d+\/\d+\/\d+$/.test(operation)
      ) throw new Error("invalid imported operation");
      if (
        provider
          ? !policy.imports.includes(provider)
          : target === "discord"
          ? !policy.discord
          : !Object.hasOwn(config.peers, target)
      ) {
        throw new Error("import is not permitted");
      }
      const controller = new AbortController();
      const signal = AbortSignal.any([
        controller.signal,
        ...(origin.grantExpiresAt === null
          ? []
          : [AbortSignal.timeout(Math.max(1, origin.grantExpiresAt - Date.now()))]),
      ]);
      const watcher = setInterval(() => {
        try {
          store.authorize(id);
        } catch {
          controller.abort();
        }
      }, 250);
      try {
        if (provider) {
          const { webRequest } = await import("./web.ts");
          signal.throwIfAborted();
          store.authorize(id);
          const value = await webRequest(provider, name, args[0], config.limits, signal);
          store.authorize(id);
          return value;
        }
        const credential = await loadCredential(credentialDirectory);
        if (credential.application !== context.application) throw new Error("import application changed");
        const [{ REST }, { API }] = await Promise.all([import("@discordjs/rest"), import("@discordjs/core/http-only")]);
        signal.throwIfAborted();
        store.authorize(id);
        let value: unknown;
        if (target === "discord") {
          const { discord } = await import("./discord/capability.ts");
          value = await discord(
            new API(new REST({ version: "10" }).setToken(credential.token)),
            origin,
            args[0],
            store,
            signal,
            operation,
            config.peers,
          );
        } else {
          const peer = config.peers[target];
          const input = z.strictObject({ text: z.string().min(1).optional(), code: z.string().min(1).optional() })
            .refine((value) => (value.text === undefined) !== (value.code === undefined)).parse(args[0]);
          const request = createHash("sha256").update(JSON.stringify([id, operation, target])).digest("hex");
          const path = await Deno.realPath(peer.directory);
          const configured = await configureInstance(
            parseConfig(await Deno.readTextFile(join(path, "ac.yaml")), path),
            signal,
          );
          const entries = Object.entries(configured.agents);
          if (entries.length !== 1) throw new Error("peer invocation requires one named target deployment");
          const [policy, agent] = entries[0];
          const identity = peer.temporary ? credential : await loadCredential(path);
          using targetStore = new Store(configured);
          const caller = { agent: directory, request: id, branch: Number(operation.split("/")[1]) };
          signal.throwIfAborted();
          store.authorize(id);
          targetStore.admit({
            id: request,
            context: { ...context, application: identity.application, policy, member: credential.bot, caller },
            input: { ...input, queue: false, persist: !peer.temporary },
            source: { view: "agent", replace: false, createThread: false },
          }, `peer:${request}`);
          const admission = targetStore.request(request)!;
          const { execute } = await import("./connector.ts");
          const runtime = { ...configured, identity, credentialDirectory: peer.temporary ? credentialDirectory : path };
          const api = new API(new REST({ version: "10" }).setToken(identity.token));
          let result: unknown;
          if (admission.facts.delivered) {
            if (peer.temporary) {
              throw new Error("Temporary peer outcome is no longer retained; do not repeat its effects.");
            }
            result = await runAgent({
              agent,
              context: admission.context,
              entry: "observe",
              input: { request, after: Number.MAX_SAFE_INTEGER },
              signal,
            });
          } else if (!admission.facts.failure && !admission.facts.cancelled) {
            result = await execute(admission, runtime, api, targetStore, new Map(), signal, false);
          }
          const facts = targetStore.request(request)!.facts;
          if (!facts.delivered && (signal.aborted || facts.abort_requested)) {
            targetStore.event(request, "abort_requested");
            await execute(
              targetStore.request(request)!,
              runtime,
              api,
              targetStore,
              new Map(),
              AbortSignal.timeout(configured.limits.stop_ms),
              true,
            );
          }
          if (!targetStore.last(request, "delivered")) {
            throw new Error(`Peer ${target} has no terminal outcome; inspect target request ${request}`);
          }
          const outcome = Outcome.parse(result);
          if (outcome.error) {
            throw new AgentError(
              outcome.error.code,
              outcome.error.message,
              outcome.error.detail,
              outcome.error.context,
            );
          }
          if (outcome.state !== "done") throw new Error(`Peer ${target} ended ${outcome.state}`);
          value = { agent: path, request, run: outcome.run, branch: outcome.branch, value: outcome.value };
        }
        store.authorize(id);
        return value;
      } finally {
        clearInterval(watcher);
        controller.abort();
      }
    },
  );
}
