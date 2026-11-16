import manifest from "../deno.json" with { type: "json" };
import { diagnostic, formatDiagnostic } from "./process.ts";
import { keyring, readSecret } from "./credentials/keyring.ts";
import { Host } from "./host.ts";
import { Policy } from "./policy.ts";
import type { Source } from "./config.ts";
import { ByteSliceStream } from "@std/streams/byte-slice-stream";

async function main(): Promise<void> {
  const [command, ...args] = Deno.args.filter((value) => value !== "--debug");
  if (!command || ["help", "--help", "-h"].includes(command)) {
    console.log(
      "Usage: agc login codex|exa|tinyfish\n       agc connect|run HANDLE\n       agc check|invoke POLICY\nOPA_URL is required for run/check/invoke. --debug prints full diagnostics.",
    );
    return;
  }
  if (["--version", "-V"].includes(command)) return console.log(manifest.version);
  if (command === "login") {
    if (args.length !== 1 || !["codex", "exa", "tinyfish"].includes(args[0])) {
      throw new Error("usage: agc login codex|exa|tinyfish");
    }
    if (args[0] === "codex") await (await import("./credentials/codex.ts")).loginCodex();
    else {
      await (await keyring(args[0])).setPassword(await readSecret(`${args[0]} API key`));
      console.log(`Stored ${args[0]} API key in the platform keyring.`);
    }
    return;
  }
  if (command === "credential") {
    if (args.length !== 1 || args[0] !== "codex") throw new Error("usage: agc credential codex");
    const credential = await (await import("./credentials/codex.ts")).codexCredential();
    console.log(
      JSON.stringify({ Authorization: `Bearer ${credential.access}`, "ChatGPT-Account-Id": credential.account }),
    );
    return;
  }
  if (!["connect", "run", "check", "invoke"].includes(command) || args.length !== 1 || !args[0]) {
    throw new Error("usage: agc connect|run HANDLE, or agc check|invoke POLICY");
  }
  if (command === "connect") {
    const { botInviteUrl, saveCredential, validateToken } = await import("./credentials/discord.ts");
    const { registerCommand } = await import("./discord/commands.ts");
    const token = await readSecret("Discord bot token");
    const identity = await validateToken(token);
    await registerCommand(token, identity.application);
    await saveCredential(args[0], { token, application: identity.application, bot: identity.bot });
    console.log(
      `Connected as ${identity.botName}\nInvite: ${await botInviteUrl(identity.application)}\nHandle: ${args[0]}`,
    );
    return;
  }
  const endpoint = Deno.env.get("OPA_URL");
  if (!endpoint) throw new Error("OPA_URL is required");
  await using host = new Host(new Policy(new URL(endpoint)));
  if (command === "run") {
    const credential = await (await import("./credentials/discord.ts")).loadCredential(args[0]);
    await (await import("./discord/commands.ts")).registerCommand(credential.token, credential.application);
    await (await import("./discord/gateway.ts")).runConnector(args[0], credential, host);
    return;
  }
  const source: Source = {
    platform: "local",
    connector: null,
    subject: { handle: "local:operator", roles: [] },
    resource: { application: null, channel: null, parent: null, guild: null, conversation: "local" },
    event: { id: crypto.randomUUID(), dm: false, mentioned: false, command: true },
    requested_policy: args[0],
  };
  const decision = await host.policy.select(source, host.signal);
  if (!decision || decision.policy !== args[0]) throw new Error("Policy does not authorize the local operator");
  if (command === "check") {
    return console.log(`${decision.policy}: ${decision.settings.handle}: ${decision.settings.janet.module}`);
  }
  const input = await new Response(
    Deno.stdin.readable.pipeThrough(new ByteSliceStream(0, decision.settings.limits.rpc_bytes + 1)),
  ).bytes();
  if (input.length > decision.settings.limits.rpc_bytes) throw new Error("Input exceeds rpc_bytes");
  const result = await host.invoke(decision, source, input, (text) => console.log(text));
  if (result !== null) console.log(typeof result === "string" ? result : JSON.stringify(result));
}

if (import.meta.main) {
  main().catch((error) => {
    console.error(formatDiagnostic(diagnostic(error)));
    Deno.exitCode = 1;
  });
}
