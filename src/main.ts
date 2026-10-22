import manifest from "../deno.json" with { type: "json" };
import { join, resolve } from "node:path";
import { stripVTControlCharacters } from "node:util";

async function main(): Promise<void> {
  const [command, ...args] = Deno.args.filter((value) => !["--debug", "--json"].includes(value));
  if (!command || ["help", "--help", "-h"].includes(command)) {
    console.log(
      "Usage: agc connect [DIRECTORY]\n       agc check [DIRECTORY]\n       agc run [DIRECTORY]\n       agc login openrouter\n       agc logout openrouter\n       agc auth status\n       agc incident ID [DIRECTORY] [--json]\nOptions: --debug prints full diagnostics",
    );
    return;
  }
  if (["--version", "-V"].includes(command)) return console.log(manifest.version);
  if (["login", "logout", "auth"].includes(command)) {
    const { loginOpenRouter, logoutOpenRouter, openRouterStatus } = await import("./model/auth.ts");
    if (command === "login" && args.length === 1 && args[0] === "openrouter") return await loginOpenRouter();
    if (command === "logout" && args.length === 1 && args[0] === "openrouter") return await logoutOpenRouter();
    if (command === "auth" && args.length === 1 && args[0] === "status") return await openRouterStatus();
    throw new Error(`invalid ${command} arguments`);
  }
  if (command === "incident" && args.length >= 1 && args.length <= 2) {
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(join(resolve(args[1] ?? "."), ".agc", "requests.db"), { readOnly: true });
    try {
      const rows = db.prepare(
        "SELECT kind,created_at,data FROM request_events WHERE request=? AND kind IN ('failure','detached','diagnostic') ORDER BY id",
      ).all(args[0]);
      if (!rows.length) throw new Error("incident is not retained in this deployment");
      const records = rows.map((row) => ({
        kind: row.kind,
        created_at: row.created_at,
        data: JSON.parse(row.data as string),
      }));
      if (Deno.args.includes("--json")) console.log(JSON.stringify(records, null, 2));
      else {for (const row of records) {
          const { code, message, detail, context, stage } = row.data;
          console.log(
            stripVTControlCharacters(
              [
                `${row.created_at} · ${row.kind} · ${code ?? ""}${stage ? ` · ${stage}` : ""}`,
                message,
                detail,
                context && JSON.stringify(context, null, 2),
              ].filter(Boolean).join("\n"),
            ) + "\n",
          );
        }}
    } finally {
      db.close();
    }
    return;
  }
  if (command === "capability" && args.length === 2) {
    const { capability } = await import("./capability.ts");
    await capability(await Deno.realPath(resolve(args[0])), args[1]);
    Deno.exit(Deno.exitCode);
  }
  if (!["connect", "check", "run"].includes(command) || args.length > 1) {
    throw new Error(`usage: agc connect|check|run [DIRECTORY]`);
  }
  const directory = resolve(args[0] ?? ".");
  if (command === "connect") await Deno.mkdir(directory, { recursive: true });
  const path = await Deno.realPath(directory);
  const configPath = join(path, "ac.yaml");
  const { configureParameters, emptyConfig, parseConfig } = await import("./config.ts");
  const agents: Record<string, import("./config.ts").Agent> = {};
  let source: string;
  try {
    source = await Deno.readTextFile(configPath);
  } catch (error) {
    if (command !== "connect" || !(error instanceof Deno.errors.NotFound)) throw error;
    source = emptyConfig();
    await Deno.writeTextFile(configPath, source, { createNew: true, mode: 0o600 });
  }
  const config = parseConfig(source, path, command === "connect");
  const { runAgent, materializePackages } = await import("./agent.ts");
  if (Object.values(config.agents).some((agent) => agent.discord || agent.models.length)) {
    await materializePackages(path);
  }
  for (const [name, agent] of Object.entries(config.agents)) {
    agents[name] = configureParameters(
      agent,
      await runAgent({
        agent,
        entry: "describe",
        input: "",
        signal: AbortSignal.timeout(config.limits.lifetime_ms),
      }),
    );
    if (command === "check") console.log(`${name}: ${agent.program.sourceDir}#${agent.program.entryModule}`);
  }
  if (command === "check") return;
  const { botInviteUrl, loadCredential, readSecret, registerCommand, saveCredential, validateToken } = await import(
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
    await registerCommand(credential.token, credential.application, agents);
    const { runConnector } = await import("./connector.ts");
    await runConnector({
      token: credential.token,
      config: { ...config, agents, identity: { application: credential.application, bot: credential.bot } },
    });
  }
}

if (import.meta.main) {
  main().catch((error) => {
    console.error(
      stripVTControlCharacters(
        Deno.args.includes("--debug")
          ? error instanceof Error
            ? `${error.stack}\n${"detail" in error ? error.detail : ""}\n${
              "context" in error ? JSON.stringify(error.context, null, 2) : ""
            }`
            : String(error)
          : error instanceof Error
          ? error.message
          : String(error),
      ),
    );
    Deno.exit(1);
  });
}
