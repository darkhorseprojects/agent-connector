import { join } from "node:path";
import { ByteSliceStream } from "@std/streams/byte-slice-stream";
import { z } from "zod";
import { parseConfig } from "./config.ts";
import { loadCredential } from "./discord/credentials.ts";
import { loadOpenRouterKey } from "./model/auth.ts";
import { selectPolicy } from "./route.ts";
import { Store } from "./store.ts";
import { render } from "./discord/renderer.ts";

export async function capability(directory: string, kind: string): Promise<void> {
  const config = parseConfig(await Deno.readTextFile(join(directory, "ac.yaml")), directory);
  const store = new Store(config);
  const encoder = new TextEncoder();
  const controller = new AbortController();
  let watcher: ReturnType<typeof setInterval> | undefined;
  let response: Uint8Array;
  let maximumBytes = config.limits.rpc_bytes;
  try {
    const bytes = new Uint8Array(
      await new Response(
        Deno.stdin.readable.pipeThrough(new ByteSliceStream(0, maximumBytes + 1)),
      ).arrayBuffer(),
    );
    if (bytes.length > maximumBytes) throw new Error("capability input exceeds byte limit");
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    if (!text.endsWith("\n") || text.indexOf("\n") !== text.length - 1) throw new Error("invalid capability input");
    const request = z.strictObject({ scope: z.string(), input: z.json(), presentation: z.array(z.unknown()) }).parse(
      JSON.parse(text),
    );
    const authority = store.authority(request.scope);
    const context = authority.context;
    const policy = config.agents[context.policy];
    if (
      !policy || policy.deployment !== authority.deployment ||
      selectPolicy(config, context).policy !== context.policy
    ) {
      throw new Error("capability authority changed");
    }
    const credential = await loadCredential(directory);
    if (credential.application !== context.application) throw new Error("capability application changed");
    maximumBytes = authority.maximumBytes = Math.min(authority.maximumBytes, maximumBytes);
    const signal = AbortSignal.any([
      controller.signal,
      AbortSignal.timeout(Math.max(1, authority.expires - Date.now())),
    ]);
    watcher = setInterval(() => {
      try {
        store.authority(request.scope);
      } catch {
        controller.abort();
      }
    }, 250);
    let value: unknown;
    if (kind === "discord" && policy.discord) {
      const [{ REST }, { API }, { discord }] = await Promise.all([
        import("@discordjs/rest"),
        import("@discordjs/core/http-only"),
        import("./discord/capability.ts"),
      ]);
      const api = new API(new REST({ version: "10" }).setToken(credential.token));
      if (!authority.request && request.presentation.length) {
        throw new Error("presentation requires an admitted request");
      }
      for (const item of request.presentation) {
        const { frame, messages } = render(
          item,
          false,
          !!store.last(
            authority.request!,
            "delivery_attempt",
            "execution",
            String((item as { execution?: unknown })?.execution),
          ),
        );
        if (
          frame.type === "start" && frame.root && frame.persist &&
          frame.execution === `${authority.request}/${frame.branch}` &&
          !store.last(authority.request!, "application_accepted")
        ) {
          store.event(authority.request!, "application_accepted", { run: frame.run, branch: frame.branch });
        }
        for (const message of messages) await store.deliver(authority.request!, message, context.channel, api, signal);
      }
      value = await discord(
        api,
        authority,
        request.input,
        store,
        signal,
      );
    } else if (kind === "model" && policy.models.length) {
      const { model } = await import("./model/capability.ts");
      value = await model(
        await loadOpenRouterKey(),
        policy.models,
        maximumBytes,
        request.scope,
        request.input,
        store,
        signal,
      );
    } else throw new Error("capability is not permitted");
    store.authority(request.scope);
    response = encoder.encode(JSON.stringify({ value }) + "\n");
    if (response.length > maximumBytes) throw new Error("capability output exceeds byte limit");
  } catch (error) {
    response = encoder.encode(
      JSON.stringify({
        error: {
          code: error instanceof Error ? "code" in error ? String(error.code) : error.name : "CapabilityFailed",
          message: error instanceof Error ? error.message : String(error),
          detail: error instanceof Error ? error.stack : undefined,
          context: { capability: kind },
        },
      }) + "\n",
    );
    if (response.length > maximumBytes) throw error;
    Deno.exitCode = 1;
  } finally {
    clearInterval(watcher);
    controller.abort();
    store.close();
  }
  let offset = 0;
  while (offset < response.length) offset += await Deno.stdout.write(response.subarray(offset));
}
