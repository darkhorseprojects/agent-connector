import type { Source } from "../config.ts";
import type { Host } from "../host.ts";

export async function invokeAgent(
  host: Host,
  policy: string,
  caller: string,
  input: string,
  signal: AbortSignal,
  chain: readonly string[],
) {
  const source: Source = {
    platform: "agent",
    connector: null,
    subject: { handle: caller, roles: [] },
    resource: { application: null, channel: null, parent: null, guild: null, conversation: crypto.randomUUID() },
    event: { id: crypto.randomUUID(), dm: false, mentioned: false, command: false },
    requested_policy: policy,
  };
  const decision = await host.policy.select(source, signal);
  if (!decision || decision.policy !== policy) throw new Error("Peer policy does not authorize this agent");
  return await host.invoke(decision, source, new TextEncoder().encode(input), undefined, signal, chain);
}
