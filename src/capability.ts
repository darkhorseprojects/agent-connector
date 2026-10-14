import { join } from "@std/path";
import { REST } from "discord.js";
import { parseConfig } from "./config.ts";
import { discord, type DiscordRest } from "./discord/capability.ts";
import { loadCredential } from "./discord/credentials.ts";
import { loadOpenRouterKey } from "./model/auth.ts";
import { model } from "./model/capability.ts";
import { selectPolicy } from "./route.ts";
import { Store } from "./store.ts";

export async function capability(directory: string, kind: string): Promise<void> {
  const config = parseConfig(await Deno.readTextFile(join(directory, "ac.yaml")), directory);
  const store = new Store(directory);
  const encoder = new TextEncoder();
  const controller = new AbortController();
  let watcher: ReturnType<typeof setInterval> | undefined;
  try {
    const bytes = new Uint8Array(config.limits.rpcBytes);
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
    if (!request || typeof request.scope !== "string" || Object.keys(request).sort().join() !== "input,scope") {
      throw new Error("invalid capability input");
    }
    const authority = store.authority(request.scope);
    const context = authority.context;
    const policy = config.agents[context.policy];
    if (
      !policy || policy.deployment !== authority.deployment ||
      selectPolicy(config, context.memberId, context.channelId, context.parentChannelId, context.guildId).policy !==
        context.policy
    ) {
      throw new Error("capability authority changed");
    }
    const credential = await loadCredential(directory);
    if (credential.application !== context.application) throw new Error("capability application changed");
    authority.models = authority.models.filter((name) => policy.modelAccess.has(name));
    authority.maximumBytes = Math.min(authority.maximumBytes, config.limits.rpcBytes);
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
    const write = async (value: unknown) => {
      const data = encoder.encode(JSON.stringify(value) + "\n");
      if (data.length > authority.maximumBytes) throw new Error("capability output exceeds byte limit");
      let offset = 0;
      while (offset < data.length) offset += await Deno.stdout.write(data.subarray(offset));
    };
    let value: unknown;
    if (kind === "discord" && policy.discord) {
      value = await discord(
        new REST({ version: "10" }).setToken(credential.token) as unknown as DiscordRest,
        authority,
        request.input,
        store,
        signal,
      );
    } else if (kind === "model" && authority.models.length) {
      value = await model(
        await loadOpenRouterKey(),
        authority,
        request.scope,
        request.input,
        store,
        signal,
        async (chunk) => {
          store.authority(request.scope);
          const size =
            Math.floor((authority.maximumBytes - encoder.encode(JSON.stringify({ chunk: "" }) + "\n").length) / 4) * 3;
          if (size < 1) throw new Error("capability frame bound is too small");
          for (let offset = 0; offset < chunk.length; offset += size) {
            await write({ chunk: chunk.subarray(offset, offset + size).toBase64() });
          }
        },
      );
    } else throw new Error("capability is not permitted");
    store.authority(request.scope);
    await write({ value });
  } catch (error) {
    const bytes = encoder.encode(
      JSON.stringify({ error: error instanceof Error ? error.message : String(error) }) + "\n",
    );
    if (bytes.length <= config.limits.rpcBytes) {
      let offset = 0;
      while (offset < bytes.length) offset += await Deno.stdout.write(bytes.subarray(offset));
    }
    Deno.exitCode = 1;
  } finally {
    clearInterval(watcher);
    controller.abort();
    store.close();
  }
}
