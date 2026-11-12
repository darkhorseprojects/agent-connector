import manifest from "../deno.json" with { type: "json" };
import { diagnostic, formatDiagnostic } from "./runtime/agent.ts";
import { join, resolve } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { keyring, readSecret } from "./credentials/keyring.ts";
import { Imports } from "./runtime/host.ts";
import { readConfig } from "./config.ts";

async function main(): Promise<void> {
  const [command, ...args] = Deno.args.filter((value) => !["--debug", "--json"].includes(value));
  if (!command || ["help", "--help", "-h"].includes(command)) {
    console.log(
      "Usage: agc login codex|exa|tinyfish\n       agc connect|init|check|run [DIRECTORY]\n       agc incident ID [DIRECTORY] [--json]\nOptions: --debug prints full diagnostics",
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
  if (
    !["connect", "init", "check", "run", "incident"].includes(command) ||
    args.length > (command === "incident" ? 2 : 1) || command === "incident" && !args.length
  ) {
    throw new Error("usage: agc connect|init|check|run [DIRECTORY], or agc incident ID [DIRECTORY]");
  }
  const definition = await readConfig(resolve(args[command === "incident" ? 1 : 0] ?? "."), true);
  await using imports = new Imports();
  const { profiles } = await imports.open(definition);
  const agent = profiles[definition.profile];
  if (command === "init") {
    if (!agent.initialize) throw new Error("application does not expose instance initialization");
    await imports.call(agent, agent.initialize);
    return;
  }
  if (command === "check") return console.log(`${definition.handle}: ${definition.module}`);
  if (command === "incident") {
    const records = imports.state(definition).incident(args[0]);
    records.push(...await imports.call(agent, "diagnostics", { request: args[0] }) as typeof records);
    records.sort((a, b) => a.created_at.localeCompare(b.created_at));
    if (Deno.args.includes("--json")) console.log(JSON.stringify(records, null, 2));
    else {for (const row of records) {
        console.log(stripVTControlCharacters(
          `${row.created_at} · ${row.source} #${row.id} · ${row.kind}\n${
            Deno.args.includes("--debug") ? JSON.stringify(row.data, null, 2) : formatDiagnostic(row.data)
          }`,
        ));
      }}
    return;
  }
  if (!definition.imports.discord) throw new Error("Discord import is required for connect/run");
  const { botInviteUrl, loadCredential, saveCredential, validateToken } = await import("./discord/credentials.ts");
  const { registerCommand } = await import("./discord/commands.ts");
  if (command === "connect") {
    const token = await readSecret("Discord bot token");
    const identity = await validateToken(token);
    await registerCommand(token, identity.application, definition, profiles);
    await saveCredential(definition.handle, { token, application: identity.application, bot: identity.bot });
    console.log(
      `Connected as ${identity.botName}\nInvite: ${await botInviteUrl(identity.application)}\nConfig: ${
        join(definition.instance, "ac.yaml")
      }`,
    );
  } else {
    const credential = await loadCredential(definition.handle);
    const commands = await registerCommand(credential.token, credential.application, definition, profiles);
    const { runConnector } = await import("./discord/gateway.ts");
    await runConnector({
      token: credential.token,
      commands,
      imports,
      config: { definition, profiles, identity: { application: credential.application, bot: credential.bot } },
    });
  }
}

if (import.meta.main) {
  main().catch((error) => {
    console.error(formatDiagnostic(diagnostic(error)));
    Deno.exitCode = 1;
  });
}
