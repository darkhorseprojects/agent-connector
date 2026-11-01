import { AgentError, serveImport } from "@darkhorseprojects/portable-agents";
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { z } from "zod";
import { parseConfig } from "./config.ts";
import { type Diagnostic, diagnostic, runAgent } from "./agent.ts";
import { configureInstance, createInstance } from "./instance.ts";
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
      if (
        name !== (target === "discord" ? "invoke" : "self") || args.length !== 1 ||
        !operation || !/^\d+\/\d+\/\d+$/.test(operation)
      ) throw new Error("invalid imported operation");
      if (target === "discord" ? !policy.discord : !Object.hasOwn(config.peers, target)) {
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
      let targetStore: Store | undefined;
      let temporary: string | undefined;
      let settled = false;
      try {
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
          let path = await Deno.realPath(peer.directory);
          let configured: Awaited<ReturnType<typeof configureInstance>>;
          if (peer.temporary) {
            signal.throwIfAborted();
            const root = resolve(directory, "..", ".ephemeral");
            await Deno.mkdir(root, { recursive: true, mode: 0o700 });
            const instance = await createInstance(join(root, request.slice(0, 32)), path, true);
            temporary = path = instance.directory;
            configured = instance.config;
            settled = true;
          } else {
            configured = await configureInstance(
              parseConfig(await Deno.readTextFile(join(path, "ac.yaml")), path),
              signal,
            );
          }
          const entries = Object.entries(configured.agents);
          if (entries.length !== 1) throw new Error("peer invocation requires one named target deployment");
          const [policy, agent] = entries[0];
          const identity = temporary ? credential : await loadCredential(path);
          targetStore = new Store(configured);
          if (temporary && !agent.settle) {
            throw new Error(
              "temporary instances require an application settlement entry",
            );
          }
          const caller = { agent: directory, request: id, branch: Number(operation.split("/")[1]) };
          signal.throwIfAborted();
          store.authorize(id);
          targetStore.admit({
            id: request,
            context: { ...context, application: identity.application, policy, member: credential.bot, caller },
            input: { ...input, queue: false },
            source: { view: "agent", replace: false, createThread: false },
          }, `peer:${request}`);
          settled = false;
          const admission = targetStore.request(request)!;
          const { execute } = await import("./connector.ts");
          const runtime = { ...configured, identity, credentialDirectory: temporary ? credentialDirectory : path };
          const api = new API(new REST({ version: "10" }).setToken(identity.token));
          if (!admission.facts.delivered && !admission.facts.failure && !admission.facts.cancelled) {
            await execute(admission, runtime, api, targetStore, new Map(), signal, false);
          }
          while (!signal.aborted) {
            const facts = targetStore.request(request)!.facts;
            if (
              facts.delivered || facts.failure || facts.cancelled || facts.abort_requested || facts.observation_detached
            ) break;
            await setTimeout(100);
          }
          if (signal.aborted || targetStore.last(request, "abort_requested")) {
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
          if (temporary && agent.settle) {
            await runAgent({ agent, entry: agent.settle, input: {} });
            settled = true;
          }
          const outcome = targetStore.last<{ value?: unknown }>(request, "delivered");
          if (!outcome) {
            const failure = targetStore.last<Diagnostic>(request, "failure");
            if (failure) throw new AgentError(failure.code, failure.message, failure.detail, failure.context);
            throw new Error(`Peer ${target} has no terminal outcome; inspect target request ${request}`);
          }
          value = {
            agent: path,
            request,
            ...targetStore.last(request, "application_accepted") as object,
            value: outcome.value,
          };
        }
        store.authorize(id);
        return value;
      } catch (error) {
        const failure = diagnostic(error);
        throw new AgentError(
          failure.code,
          failure.message,
          failure.detail,
          temporary && !settled ? { instance: temporary, cause: failure.context } : failure.context,
        );
      } finally {
        clearInterval(watcher);
        controller.abort();
        targetStore?.[Symbol.dispose]();
        if (temporary && settled) await Deno.remove(temporary, { recursive: true });
      }
    },
  );
}
