import { decode, encode, type Message } from "@darkhorseprojects/portable-agents";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import { parseConfig } from "./config.ts";
import { Admission, diagnostic, runAgent } from "./agent.ts";
import { configureInstance } from "./instance.ts";
import { loadCredential } from "./discord/credentials.ts";
import { Store } from "./store.ts";

export async function importModule(directory: string, id: string, target: string, credentialDirectory: string) {
  const config = parseConfig(await Deno.readTextFile(join(directory, "ac.yaml")), directory);
  using store = new Store(config);
  const writer = Deno.stdout.writable.getWriter();
  const limit = config.limits.rpc_bytes;
  let response: Uint8Array;
  try {
    let call: Message | undefined;
    for await (const message of decode(Deno.stdin.readable, limit)) {
      if (message.type !== "call") throw new Error("Expected one capability call");
      call = message;
    }
    if (call?.type !== "call") throw new Error("Missing capability call");
    const name = call.method;
    const { arguments: args, operation } = z.strictObject({
      arguments: z.array(z.unknown()),
      operation: z.string().regex(/^\d+\/\d+\/\d+$/),
    }).parse(call.params);
    await writer.write(encode({ version: 1, type: "ready" }, limit));
    const origin = store.authorize(id);
    const context = origin.context;
    const policy = config.agents[context.policy];
    const provider = target === "connector/exa" ? "exa" : target === "connector/tinyfish" ? "tinyfish" : undefined;
    if (
      args.length !== 1 ||
      (provider
        ? !["search", "fetch"].includes(name)
        : target === "discord"
        ? name !== "invoke"
        : !["self", "status"].includes(name)) ||
      (provider
        ? !policy.imports.includes(provider)
        : target === "discord"
        ? !policy.discord
        : !Object.hasOwn(config.peers, target))
    ) throw new Error("Capability is not permitted");
    const controller = new AbortController();
    const signal = AbortSignal.any([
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
      } else if (target === "discord") {
        const credential = await loadCredential(credentialDirectory);
        if (credential.application !== context.application) throw new Error("Capability application changed");
        const [{ REST }, { API }, { discord }] = await Promise.all([
          import("@discordjs/rest"),
          import("@discordjs/core/http-only"),
          import("./discord/capability.ts"),
        ]);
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
        const path = await Deno.realPath(peer.directory);
        const configured = await configureInstance(
          parseConfig(await Deno.readTextFile(join(path, "ac.yaml")), path),
          signal,
        );
        const entries = Object.entries(configured.agents);
        if (entries.length !== 1) throw new Error("Peer invocation requires one target deployment");
        const [policy, agent] = entries[0];
        const reciprocal = Object.values(configured.peers).find((peer) => peer.directory === directory);
        if (!reciprocal) throw new Error("Reciprocal peer authority is not granted");
        using targetStore = new Store(configured);
        if (name === "status") {
          const handle = z.object({
            agent: z.literal(path),
            request: z.string(),
            store: z.string(),
            persist: z.literal(true),
          }).parse(args[0]);
          const admission = targetStore.authorize(handle.request, false);
          if (admission.context.caller?.agent !== directory || admission.context.caller.request !== id) {
            throw new Error("Peer task belongs to a different caller");
          }
          value = await runAgent({
            agent,
            context: admission.context,
            entry: "status",
            input: { request: handle.request, store: handle.store },
            signal,
          });
        } else {
          const input = z.strictObject({ text: z.string().min(1).optional(), code: z.string().min(1).optional() })
            .refine((input) => (input.text === undefined) !== (input.code === undefined)).parse(args[0]);
          if (input.code && (!peer.code || !reciprocal.code)) throw new Error("Peer code execution is not granted");
          const credential = await loadCredential(credentialDirectory);
          const identity = peer.temporary ? credential : await loadCredential(path);
          const request = createHash("sha256").update(JSON.stringify([id, operation, target])).digest("hex");
          targetStore.admit({
            id: request,
            context: {
              ...context,
              application: identity.application,
              policy,
              member: credential.bot,
              caller: { agent: directory, request: id, task: Number(operation.split("/")[1]) },
            },
            input: { ...input, persist: !peer.temporary },
            source: { view: "agent", replace: false, createThread: false },
          }, `peer:${request}`);
          const admission = targetStore.authorize(request, false);
          targetStore.event(request, "invocation_attempted");
          const invocation = {
            agent,
            context: admission.context,
            input: JSON.parse(admission.input!),
            request,
            expires: admission.grantExpiresAt,
            credentialDirectory: peer.temporary ? credentialDirectory : path,
          };
          let receipt: z.infer<typeof Admission>;
          if (peer.temporary) {
            if (admission.facts.invocation_attempted) throw new Error("Temporary peer admission cannot be replayed");
            const detach = new AbortController();
            let accepted: z.infer<typeof Admission> | undefined;
            try {
              await runAgent({
                ...invocation,
                entry: "self",
                signal: AbortSignal.any([signal, detach.signal]),
                observe: (event) => {
                  if (event.type === "output") {
                    accepted = Admission.parse(event.value);
                    targetStore.present(request, accepted);
                    detach.abort();
                  }
                },
              });
            } catch (error) {
              if (!accepted || !detach.signal.aborted) throw error;
            }
            if (!accepted) throw new Error("Temporary peer admission was not received");
            receipt = accepted;
          } else {
            await runAgent({
              ...invocation,
              entry: "run",
              input: { request, wait: agent.limits.admissionSeconds },
              background: true,
            });
            receipt = Admission.parse(await runAgent({ ...invocation, entry: "self", signal }));
            targetStore.present(request, receipt);
          }
          value = { agent: path, ...receipt };
        }
      }
      store.authorize(id);
      response = encode({ version: 1, type: "result", value }, limit);
    } finally {
      clearInterval(watcher);
      controller.abort();
    }
  } catch (error) {
    response = encode({ version: 1, type: "error", error: diagnostic(error) }, limit);
  }
  try {
    await writer.write(response);
    await writer.close();
  } finally {
    writer.releaseLock();
  }
}
