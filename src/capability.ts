import { join } from "@std/path";
import { parseConfig } from "./config.ts";
import { loadCredential } from "./discord/credentials.ts";
import { loadOpenRouterKey } from "./model/auth.ts";
import { selectPolicy } from "./route.ts";
import { Store } from "./store.ts";

export async function capability(directory: string, kind: string): Promise<void> {
  const config = parseConfig(await Deno.readTextFile(join(directory, "ac.yaml")), directory);
  const store = new Store(config);
  const encoder = new TextEncoder();
  const controller = new AbortController();
  let watcher: ReturnType<typeof setInterval> | undefined;
  let response: Uint8Array;
  let maximumBytes = config.limits.rpc_bytes;
  try {
    const bytes = new Uint8Array(maximumBytes);
    let used = 0;
    while (used < bytes.length) {
      const count = await Deno.stdin.read(bytes.subarray(used));
      if (count === null) break;
      used += count;
    }
    if (used === bytes.length && await Deno.stdin.read(new Uint8Array(1)) !== null) {
      throw new Error("capability input exceeds byte limit");
    }
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, used));
    if (!text.endsWith("\n") || text.indexOf("\n") !== text.length - 1) throw new Error("invalid capability input");
    const request = JSON.parse(text);
    if (
      !request || typeof request.scope !== "string" || typeof request.input !== "string" ||
      Object.keys(request).sort().join() !== "input,scope"
    ) {
      throw new Error("invalid capability input");
    }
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
    authority.models = authority.models.filter((name) => policy.models.includes(name));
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
    const input: unknown = JSON.parse(request.input);
    let value: unknown;
    if (kind === "discord" && policy.discord) {
      const [{ REST }, { discord }] = await Promise.all([import("@discordjs/rest"), import("./discord/capability.ts")]);
      value = await discord(
        new REST({ version: "10" }).setToken(credential.token),
        authority,
        input,
        store,
        signal,
      );
    } else if (kind === "model" && authority.models.length) {
      const { model } = await import("./model/capability.ts");
      value = await model(await loadOpenRouterKey(), authority, request.scope, input, store, signal);
    } else throw new Error("capability is not permitted");
    store.authority(request.scope);
    response = encoder.encode(JSON.stringify({ value: JSON.stringify(value) }) + "\n");
    if (response.length > maximumBytes) throw new Error("capability output exceeds byte limit");
  } catch (error) {
    response = encoder.encode(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }) + "\n");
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
