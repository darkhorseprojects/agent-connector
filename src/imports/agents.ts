import type { Message } from "@darkhorseprojects/portable-agents";
import { type Deployment, readConfig } from "../config.ts";
import type { Host } from "../host.ts";

export async function agentBindings(source: Deployment, profile: string) {
  const bindings: Record<string, string> = Object.create(null);
  for (const [alias, peer] of Object.entries(source.policies[profile].imports.agents)) {
    const target = await readConfig(peer.directory);
    for (const name of peer.bindings) {
      const binding = target.exports[name];
      if (!binding || !binding.callers.includes(source.handle)) {
        throw new Error(`Peer export is not granted: ${alias}/${name}`);
      }
      bindings[`${alias}/${name}`] = binding.documentation;
    }
  }
  return bindings;
}
export async function invokeAgent(
  host: Host,
  source: Deployment,
  profile: string,
  name: string,
  suffix: string,
  call: Extract<Message, { type: "call" }>,
  signal: AbortSignal,
) {
  const peer = source.policies[profile].imports.agents[name];
  if (!peer?.bindings.includes(suffix)) throw new Error("Peer binding is not granted");
  const target = await readConfig(peer.directory);
  const binding = target.exports[suffix];
  if (!binding?.callers.includes(source.handle)) throw new Error("Target does not authorize this caller");
  const agent = (await host.open(target)).profiles[binding.profile];
  return await host.call(agent, binding.method, call.params, { caller: call.caller, signal });
}
