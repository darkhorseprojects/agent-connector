import type { Message } from "@darkhorseprojects/portable-agents";
import { z } from "zod";
import { type Deployment, readConfig } from "../config.ts";
import { Handle } from "../runtime/agent.ts";
import type { Imports } from "../runtime/host.ts";

export const agentBindings = new Map([
  ["", ["self", "Admit independent work; supply text or code and optional persist. Returns a work handle."]],
  ["status", ["status", "Read a work handle's root outcome."]],
  ["wait", ["wait", "Wait for a work handle's root outcome."]],
]);

export async function invokeAgent(
  host: Imports,
  source: Deployment,
  name: string,
  suffix: string,
  call: Extract<Message, { type: "call" }>,
  signal: AbortSignal,
) {
  const binding = agentBindings.get(suffix);
  const peer = source.imports.agents[name];
  if (!binding || !peer) throw new Error("Agent binding is not granted");
  const target = await readConfig(peer.directory);
  if (target.handle === source.handle) throw new Error("An agent cannot import itself through Connector");
  const reciprocal = Object.values(target.imports.agents).find((grant) =>
    grant.directory === source.instance && grant.temporary === peer.temporary
  );
  if (!reciprocal) throw new Error("Reciprocal peer authority is not granted");
  const agent = (await host.open(target)).profiles[target.profile];
  const [method] = binding;
  if (method === "self") {
    const input = z.strictObject({
      text: z.string().min(1).optional(),
      code: z.string().min(1).optional(),
      persist: z.boolean().default(true),
    }).refine((value) => Number(value.text !== undefined) + Number(value.code !== undefined) === 1).parse(call.params);
    if (peer.temporary === input.persist) throw new Error("Peer persistence is not granted");
    if (input.code && (!peer.code || !reciprocal.code)) throw new Error("Peer code is not granted");
    return await host.call(agent, "self", { ...input, request: crypto.randomUUID(), at: new Date().toISOString() }, {
      caller: call.caller,
      signal,
    });
  }
  const handle = Handle.parse(call.params);
  if (peer.temporary === handle.persist) throw new Error("Peer persistence is not granted");
  const owner = z.object({ author: z.string() }).parse(
    await host.call(agent, "authorize", { ...handle, inspect: true }, { caller: call.caller, signal }),
  );
  if (owner.author !== call.caller) throw new Error("Work belongs to another author");
  if (method === "wait" && handle.persist) await host.call(agent, "resume", {}, { caller: call.caller, signal });
  return await host.call(agent, method, handle, { caller: call.caller, signal });
}
