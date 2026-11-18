import manifest from "../deno.json" with { type: "json" };
import { join } from "node:path";
import { diagnostic, formatDiagnostic } from "./process.ts";
import { keyring, readSecret } from "./credentials/keyring.ts";
import { Host } from "./host.ts";
import { Policy } from "./policy.ts";
import { Deployment } from "./config.ts";

async function main(): Promise<void> {
  const [command, ...args] = Deno.args.filter((value) => value !== "--debug");
  if (!command || ["help", "--help", "-h"].includes(command)) {
    console.log(
      "Usage: agc login codex|exa|tinyfish\n       agc connect|run DIRECTORY\nReads DIRECTORY/ac.json. --debug includes diagnostic details in logs and authorized Discord replies.",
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
  if (!["connect", "run"].includes(command) || args.length !== 1 || !args[0]) {
    throw new Error("usage: agc connect|run DIRECTORY");
  }
  const directory = await Deno.realPath(args[0]);
  const filename = join(directory, "ac.json");
  const deployment = Deployment.parse(JSON.parse(await Deno.readTextFile(filename)));
  const handle = Object.values(deployment.policies)[0].handle;
  await using host = new Host(new Policy(new URL(deployment.opa)));
  const policies = Object.entries(deployment.policies).filter(([, settings]) => !settings.disabled);
  const discovery = await Promise.all(policies.map(([, settings]) => host.describe(settings)));
  if (command === "connect") {
    const { botInviteUrl, saveCredential, validateToken } = await import("./credentials/discord.ts");
    const { registerCommand } = await import("./discord/commands.ts");
    const token = await readSecret("Discord bot token");
    const identity = await validateToken(token);
    await registerCommand(token, identity.application, discovery);
    await saveCredential(handle, { token, application: identity.application, bot: identity.bot });
    console.log(
      `Connected as ${identity.botName}\nInvite: ${await botInviteUrl(
        identity.application,
      )}\nConfiguration: ${filename}\nHandle: ${handle}`,
    );
    return;
  }
  console.error(`Configuration: ${filename}\nOPA: ${deployment.opa}`);
  const credential = await (await import("./credentials/discord.ts")).loadCredential(handle);
  const commands = await (await import("./discord/commands.ts")).registerCommand(
    credential.token,
    credential.application,
    discovery,
  );
  await Promise.all(policies.map(([policy, settings], i) => discovery[i].intake && host.activate(settings, policy)));
  await (await import("./discord/gateway.ts")).runConnector(handle, credential, host, commands);
}

if (import.meta.main) {
  main().catch((error) => {
    console.error(formatDiagnostic(diagnostic(error)));
    Deno.exitCode = 1;
  });
}
