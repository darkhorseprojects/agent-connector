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
      "Usage: agc login chatgpt DIRECTORY [PROFILE] | login exa|tinyfish\n       agc connect|run DIRECTORY\nReads DIRECTORY/ac.json. --debug includes diagnostic details in logs and authorized Discord replies.",
    );
    return;
  }
  if (["--version", "-V"].includes(command)) return console.log(manifest.version);
  if (command === "login") {
    if (args[0] === "chatgpt" && (args.length === 2 || args.length === 3)) {
      const deployment = Deployment.parse(JSON.parse(await Deno.readTextFile(join(args[1], "ac.json"))));
      await (await import("./credentials/chatgpt.ts")).chatgpt(
        Object.values(deployment.policies)[0].handle,
        args[2] ?? "default",
        true,
      );
      console.log("ChatGPT plan connected.");
    } else if (args.length === 1 && ["exa", "tinyfish"].includes(args[0])) {
      await (await keyring(args[0])).setPassword(await readSecret(`${args[0]} API key`));
      console.log(`Stored ${args[0]} API key in the platform keyring.`);
    } else throw new Error("usage: agc login chatgpt DIRECTORY [PROFILE] | login exa|tinyfish");
    return;
  }
  if (command === "credential") {
    if (args[0] !== "chatgpt" || ![3, 4].includes(args.length) || args.at(-1) !== "https://api.openai.com") {
      throw new Error("ChatGPT credentials require the public OpenAI origin");
    }
    const access = await (await import("./credentials/chatgpt.ts")).chatgpt(
      args[1],
      args.length === 4 ? args[2] : "default",
      false,
    );
    console.log(JSON.stringify({ Authorization: `Bearer ${access}` }));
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
  await Promise.all(
    policies.map(([policy, settings], i) =>
      discovery[i].methods.includes("activate") && host.activate(settings, policy)
    ),
  );
  await (await import("./discord/gateway.ts")).runConnector(handle, credential, host, commands);
}

if (import.meta.main) {
  main().catch((error) => {
    console.error(formatDiagnostic(diagnostic(error)));
    Deno.exitCode = 1;
  });
}
