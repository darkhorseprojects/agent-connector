import manifest from "../deno.json" with { type: "json" };
import { diagnostic, formatDiagnostic } from "./agent.ts";
import { join, resolve } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { keyring, readSecret } from "./credentials.ts";
import { Imports } from "./imports.ts";

async function main(): Promise<void> {
  const [command, ...args] = Deno.args.filter((value) => !["--debug", "--json"].includes(value));
  if (!command || ["help", "--help", "-h"].includes(command)) {
    console.log(
      "Usage: agc login codex|exa|tinyfish\n       agc create NAME --from INSTANCE\n       agc connect [DIRECTORY]\n       agc init [DIRECTORY]\n       agc check [DIRECTORY]\n       agc run [DIRECTORY]\n       agc incident ID [DIRECTORY] [--json]\nOptions: --debug prints full diagnostics",
    );
    return;
  }
  if (["--version", "-V"].includes(command)) return console.log(manifest.version);
  if (command === "login") {
    if (args.length !== 1 || !["codex", "exa", "tinyfish"].includes(args[0])) {
      throw new Error("usage: agc login codex|exa|tinyfish");
    }
    if (args[0] === "codex") {
      const { loginCodex } = await import("./codex.ts");
      await loginCodex();
    } else {
      await (await keyring(args[0])).setPassword(await readSecret(`${args[0]} API key`));
      console.log(`Stored ${args[0]} API key in the platform keyring.`);
    }
    return;
  }
  if (command === "credential") {
    if (args.length !== 1 || args[0] !== "codex") throw new Error("usage: agc credential codex");
    const { codexCredential } = await import("./codex.ts");
    const credential = await codexCredential();
    console.log(
      JSON.stringify({ Authorization: `Bearer ${credential.access}`, "ChatGPT-Account-Id": credential.account }),
    );
    return;
  }
  if (command === "create" && args.length === 3 && args[1] === "--from") {
    const { createInstance } = await import("./instance.ts");
    console.log((await createInstance(args[0], resolve(args[2]))).directory);
    return;
  }
  if (
    !["connect", "init", "check", "run", "incident"].includes(command) ||
    args.length > (command === "incident" ? 2 : 1) || command === "incident" && !args.length
  ) {
    throw new Error("usage: agc connect|init|check|run [DIRECTORY], or agc incident ID [DIRECTORY]");
  }
  const directory = resolve(args[command === "incident" ? 1 : 0] ?? ".");
  if (command === "connect") await Deno.mkdir(directory, { recursive: true, mode: 0o700 });
  const path = await Deno.realPath(directory);
  if (Deno.build.os !== "windows" && ((await Deno.stat(path)).mode! & 0o077)) {
    throw new Error("instance directory must be private; run chmod 700 on the instance directory");
  }
  const configPath = join(path, "ac.yaml");
  const { emptyConfig, parseConfig } = await import("./config.ts");
  let source: string;
  try {
    source = await Deno.readTextFile(configPath);
  } catch (error) {
    if (command !== "connect" || !(error instanceof Deno.errors.NotFound)) throw error;
    source = emptyConfig();
    await Deno.writeTextFile(configPath, source, { createNew: true, mode: 0o600 });
  }
  const deployment = parseConfig(source, path, command === "connect");
  await using imports = new Imports(deployment.limits);
  const agents: Record<string, import("./config.ts").Agent> = {};
  for (const [name, agent] of Object.entries(deployment.agents)) agents[name] = (await imports.open(agent)).agent;
  for (const [name, agent] of Object.entries(agents)) {
    if (command === "init") {
      if (!agent.initialize) throw new Error("application does not expose instance initialization");
      await imports.call(agent, agent.initialize);
    }
    if (command === "check") console.log(`${name}: ${agent.module}`);
  }
  if (["init", "check"].includes(command)) return;
  if (command === "incident") {
    const records = imports.state(path).incident(args[0]);
    for (const agent of Object.values(agents)) {
      const errors = await imports.call(agent, "diagnostics", { request: args[0] }) as typeof records;
      records.push(...errors);
    }
    records.sort((a, b) => a.created_at.localeCompare(b.created_at));
    if (Deno.args.includes("--json")) console.log(JSON.stringify(records, null, 2));
    else {for (const row of records) {
        console.log(
          stripVTControlCharacters(
            `${row.created_at} · ${row.source} #${row.id} · ${row.kind}\n${
              Deno.args.includes("--debug") ? JSON.stringify(row.data, null, 2) : formatDiagnostic(row.data)
            }`,
          ),
        );
      }}
    return;
  }
  const { botInviteUrl, loadCredential, registerCommand, saveCredential, validateToken } = await import(
    "./discord/credentials.ts"
  );
  if (command === "connect") {
    const token = await readSecret("Discord bot token");
    const identity = await validateToken(token);
    await registerCommand(token, identity.application, agents);
    await saveCredential(path, { token, application: identity.application, bot: identity.bot });
    console.log(
      `Connected as ${identity.botName}\nInvite: ${await botInviteUrl(identity.application)}\nConfig: ${configPath}`,
    );
  } else {
    const credential = await loadCredential(path);
    const commands = await registerCommand(credential.token, credential.application, agents);
    const { runConnector } = await import("./connector.ts");
    await runConnector({
      token: credential.token,
      commands,
      imports,
      config: { ...deployment, agents, identity: { application: credential.application, bot: credential.bot } },
    });
  }
}

if (import.meta.main) {
  main().catch((error) => {
    console.error(formatDiagnostic(diagnostic(error)));
    Deno.exitCode = 1;
  });
}
