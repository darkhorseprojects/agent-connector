import manifest from "../deno.json" with { type: "json" };
import { join, resolve } from "@std/path";
import { Cause, Effect, Exit } from "effect";
import { checkAgent, materializePackages } from "./agent.ts";
import { emptyConfig, parseConfig } from "./config.ts";
import { runConnector } from "./connector.ts";
import { capability } from "./capability.ts";
import { OperatorLog } from "./diagnostics.ts";
import { loginOpenRouter, logoutOpenRouter, openRouterStatus } from "./model/auth.ts";
import {
  botInviteUrl,
  loadCredential,
  readSecret,
  registerCommand,
  saveCredential,
  validateToken,
} from "./discord/credentials.ts";

const CONFIG = "ac.yaml";

async function directory(argument: string | undefined, create: boolean): Promise<string> {
  const path = resolve(Deno.cwd(), argument ?? ".");
  if (create) await Deno.mkdir(path, { recursive: true });
  return await Deno.realPath(path);
}

async function connect(path: string): Promise<void> {
  const configPath = join(path, CONFIG);
  let source: string;
  try {
    source = await Deno.readTextFile(configPath);
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
    source = emptyConfig();
    await Deno.writeTextFile(configPath, source, { createNew: true, mode: 0o644 });
  }
  const config = parseConfig(source, path, true);
  if (Object.values(config.agents).some((agent) => agent.discord || agent.modelAccess.size)) {
    await materializePackages();
  }
  for (const agent of Object.values(config.agents)) await Effect.runPromise(checkAgent(agent, config.limits));
  const token = await readSecret("Discord bot token");
  const identity = await validateToken(token);
  await registerCommand(token, identity.application, config.agents);
  await saveCredential(path, { token, application: identity.application, bot: identity.bot });
  console.log(
    `Connected as ${identity.botName}\nInvite: ${botInviteUrl(identity.application)}\nConfig: ${configPath}`,
  );
}

async function settings(path: string) {
  const [source, credential] = await Promise.all([
    Deno.readTextFile(join(path, CONFIG)),
    loadCredential(path),
  ]);
  return {
    ...parseConfig(source, path),
    identity: { application: credential.application, bot: credential.bot },
    token: credential.token,
  };
}

async function check(path: string): Promise<void> {
  const config = parseConfig(await Deno.readTextFile(join(path, CONFIG)), path);
  if (Object.values(config.agents).some((agent) => agent.discord || agent.modelAccess.size)) {
    await materializePackages();
  }
  for (const [name, agent] of Object.entries(config.agents)) {
    await Effect.runPromise(checkAgent(agent, config.limits));
    console.log(`${name}: ${agent.program.sourceDir}#${agent.program.entryModule}`);
  }
}

async function run(path: string): Promise<void> {
  const config = await settings(path);
  if (Object.values(config.agents).some((agent) => agent.discord || agent.modelAccess.size)) {
    await materializePackages();
  }
  for (const agent of Object.values(config.agents)) await Effect.runPromise(checkAgent(agent, config.limits));
  await registerCommand(config.token, config.identity.application, config.agents);
  const controller = new AbortController();
  const stop = () => controller.abort(new Error("Agent Connector interrupted"));
  const signals: Deno.Signal[] = Deno.build.os === "windows" ? ["SIGINT"] : ["SIGINT", "SIGTERM"];
  for (const signal of signals) Deno.addSignalListener(signal, stop);
  try {
    const exit = await Effect.runPromiseExit(
      Effect.scoped(runConnector({ token: config.token, config })),
      { signal: controller.signal },
    );
    if (Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause)) throw Cause.squash(exit.cause);
  } finally {
    for (const signal of signals) Deno.removeSignalListener(signal, stop);
  }
}

async function main(): Promise<void> {
  const [command, ...args] = Deno.args;
  if (!command || ["help", "--help", "-h"].includes(command)) {
    console.log(
      "Usage: agc connect [DIRECTORY]\n       agc check [DIRECTORY]\n       agc run [DIRECTORY]\n       agc login openrouter\n       agc logout openrouter\n       agc auth status\n       agc incident ID",
    );
    return;
  }
  if (["--version", "-V"].includes(command)) return console.log(manifest.version);
  if (command === "login" && args.length === 1 && args[0] === "openrouter") return await loginOpenRouter();
  if (command === "logout" && args.length === 1 && args[0] === "openrouter") return await logoutOpenRouter();
  if (command === "auth" && args.length === 1 && args[0] === "status") return await openRouterStatus();
  if (command === "incident" && args.length === 1) return console.log(await new OperatorLog().incident(args[0]));
  if (command === "capability" && args.length === 2) {
    await capability(await directory(args[0], false), args[1]);
    Deno.exit(Deno.exitCode);
  }
  if (args.length > 1) throw new Error(`usage: agc ${command} [DIRECTORY]`);
  const execute = command === "connect" ? connect : command === "check" ? check : command === "run" ? run : undefined;
  if (!execute) throw new Error(`unknown command: ${command}`);
  await execute(await directory(args[0], command === "connect"));
}

if (import.meta.main) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    Deno.exit(1);
  });
}
