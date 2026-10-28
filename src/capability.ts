import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import { ByteSliceStream } from "@std/streams/byte-slice-stream";
import { z } from "zod";
import { configureParameters, parseConfig } from "./config.ts";
import { diagnostic, materializeLibraries, runAgent } from "./agent.ts";
import { loadCredential } from "./discord/credentials.ts";
import { selectPolicy } from "./route.ts";
import { Store } from "./store.ts";

export async function capability(directory: string): Promise<void> {
  const config = parseConfig(await Deno.readTextFile(join(directory, "ac.yaml")), directory);
  const store = new Store(config);
  const encoder = new TextEncoder();
  const controller = new AbortController();
  let watcher: ReturnType<typeof setInterval> | undefined;
  let response: Uint8Array;
  let maximumBytes = config.limits.rpc_bytes;
  let targetStore: Store | undefined;
  let temporary: string | undefined;
  let settled = false;
  try {
    const bytes = new Uint8Array(
      await new Response(Deno.stdin.readable.pipeThrough(new ByteSliceStream(0, maximumBytes + 1))).arrayBuffer(),
    );
    if (bytes.length > maximumBytes) throw new Error("capability input exceeds byte limit");
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    if (!text.endsWith("\n") || text.indexOf("\n") !== text.length - 1) throw new Error("invalid capability input");
    const request = z.strictObject({
      scope: z.string(),
      operation: z.string().regex(/^\d+\/\d+\/\d+$/),
      target: z.string(),
      input: z.json(),
      presentation: z.array(z.unknown()),
    }).parse(JSON.parse(text));
    const authority = store.authority(request.scope);
    const context = authority.context;
    const policy = config.agents[context.policy];
    if (
      !policy || policy.deployment !== authority.deployment || selectPolicy(config, context).policy !== context.policy
    ) throw new Error("capability authority changed");
    const credential = await loadCredential(config.owner ?? directory);
    if (credential.application !== context.application) throw new Error("capability application changed");
    maximumBytes = authority.maximumBytes;
    const signal = AbortSignal.any([
      controller.signal,
      ...(authority.expires === null ? [] : [AbortSignal.timeout(Math.max(1, authority.expires - Date.now()))]),
    ]);
    watcher = setInterval(() => {
      try {
        store.authority(request.scope);
      } catch {
        controller.abort();
      }
    }, 250);
    const [{ REST }, { API }] = await Promise.all([import("@discordjs/rest"), import("@discordjs/core/http-only")]);
    const api = new API(new REST({ version: "10" }).setToken(credential.token));
    await store.present(authority.request, request.presentation, context.channel, api, signal);
    let value: unknown;
    if (request.target === "discord") {
      if (!policy.discord) throw new Error("Discord capability is not permitted");
      const { discord } = await import("./discord/capability.ts");
      value = await discord(api, authority, request.input, store, signal, request.operation, config.peers);
    } else {
      const peer = config.peers[request.target];
      if (!peer) throw new Error("peer is not configured");
      const input = z.strictObject({ text: z.string().min(1).optional(), code: z.string().min(1).optional() }).refine((
        value,
      ) => (value.text === undefined) !== (value.code === undefined)).parse(request.input);
      const id = createHash("sha256").update(JSON.stringify([authority.request, request.operation, request.target]))
        .digest("hex");
      let path = await Deno.realPath(peer.directory);
      const ancestry = [...context.ancestry ?? [], directory];
      if (peer.temporary) {
        const root = resolve(directory, "..", ".ephemeral");
        await Deno.mkdir(root, { recursive: true, mode: 0o700 });
        const { createInstance } = await import("./instance.ts");
        temporary = await createInstance(join(root, id.slice(0, 32)), path, directory);
        settled = true;
        path = temporary;
      }
      if (ancestry.includes(path)) throw new Error("synchronous peer cycle rejected");
      const target = parseConfig(await Deno.readTextFile(join(path, "ac.yaml")), path);
      const entries = Object.entries(target.agents);
      if (entries.length !== 1) throw new Error("peer invocation requires one named target deployment");
      const [name, deployment] = entries[0];
      const agent = configureParameters(
        deployment,
        await runAgent({ agent: deployment, entry: "describe", input: "", signal }),
      );
      const identity = temporary ? credential : await loadCredential(path);
      await materializeLibraries(path);
      targetStore = new Store(target);
      if (temporary && !agent.settle) throw new Error("temporary instances require an application settlement entry");
      const caller = { agent: directory, request: authority.request, branch: Number(request.operation.split("/")[1]) };
      targetStore.admit({
        id,
        deployment: agent.deployment,
        grantExpiresAt: target.limits.grant_lifetime_ms ? Date.now() + target.limits.grant_lifetime_ms : null,
        context: {
          ...context,
          application: identity.application,
          policy: name,
          member: credential.bot,
          caller,
          ancestry,
        },
        input: JSON.stringify({ ...input, request: id, author: credential.bot, at: new Date().toISOString() }),
        persistent: true,
        overrides: {},
        source: {
          command: false,
          view: "agent",
          replace: false,
          createThread: false,
          peer: { directory, scope: request.scope },
        },
      }, `peer:${id}`);
      settled = false;
      const admission = targetStore.open().find((item) => item.id === id);
      const targetApi = new API(new REST({ version: "10" }).setToken(identity.token));
      if (admission) {
        const { execute } = await import("./connector.ts");
        await execute(
          admission,
          { ...target, agents: { [name]: agent }, identity },
          targetApi,
          targetStore,
          new Map(),
          signal,
          false,
        );
      }
      if (signal.aborted) {
        targetStore.event(id, "abort_requested");
        await runAgent({
          agent,
          context: { ...context, caller },
          entry: "abort",
          input: JSON.stringify({ request: id, reason: "linked caller cancelled" }),
          signal: AbortSignal.timeout(target.limits.stop_ms),
        });
      }
      if (temporary && agent.settle) {
        await runAgent({ agent, entry: agent.settle, input: "{}" });
        settled = true;
      }
      const outcome = targetStore.last<{ value?: unknown }>(id, "delivered");
      if (!outcome) throw new Error(`Peer ${request.target} did not complete; inspect target request ${id}`);
      value = {
        agent: path,
        request: id,
        ...targetStore.last(id, "application_accepted") as object,
        value: outcome.value,
      };
    }
    store.authority(request.scope);
    response = encoder.encode(JSON.stringify({ value }) + "\n");
    if (response.length > maximumBytes) throw new Error("capability output exceeds byte limit");
  } catch (error) {
    const failure = diagnostic(error);
    response = encoder.encode(
      JSON.stringify({
        error: temporary && !settled
          ? { ...failure, context: { instance: temporary, cause: failure.context } }
          : failure,
      }) + "\n",
    );
    if (response.length > maximumBytes) throw error;
    Deno.exitCode = 1;
  } finally {
    clearInterval(watcher);
    controller.abort();
    targetStore?.close();
    store.close();
    if (temporary && settled) await Deno.remove(temporary, { recursive: true });
  }
  let offset = 0;
  while (offset < response.length) offset += await Deno.stdout.write(response.subarray(offset));
}
