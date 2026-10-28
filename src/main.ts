import manifest from "../deno.json" with { type: "json" };
import { diagnostic, formatDiagnostic, materializeLibraries, runAgent } from "./agent.ts";
import { join, resolve } from "node:path";
import { stripVTControlCharacters } from "node:util";

async function main(): Promise<void> {
  const [command, ...args] = Deno.args.filter((value) => !["--debug", "--json"].includes(value));
  if (!command || ["help", "--help", "-h"].includes(command)) {
    console.log(
      "Usage: agc create DIRECTORY --from INSTANCE\n       agc connect [DIRECTORY]\n       agc init [DIRECTORY]\n       agc check [DIRECTORY]\n       agc run [DIRECTORY]\n       agc incident ID [DIRECTORY] [--json]\nOptions: --debug prints full diagnostics",
    );
    return;
  }
  if (["--version", "-V"].includes(command)) return console.log(manifest.version);
  if (command === "create" && args.length === 3 && args[1] === "--from") {
    const { createInstance } = await import("./instance.ts");
    console.log(await createInstance(resolve(args[0]), resolve(args[2])));
    return;
  }
  if (command === "incident" && args.length >= 1 && args.length <= 2) {
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(join(resolve(args[1] ?? "."), ".agc", "requests.db"), { readOnly: true });
    try {
      const rows = db.prepare(
        "SELECT id,kind,created_at,data FROM request_events WHERE request=? AND (? OR kind IN ('failure','diagnostic')) ORDER BY id",
      ).all(args[0], Number(Deno.args.includes("--debug") || Deno.args.includes("--json")));
      if (!rows.length) throw new Error("incident is not retained in this deployment");
      const records = rows.map(({ id, kind, created_at, data }) => ({
        id,
        kind,
        created_at,
        data: JSON.parse(data as string),
      }));
      if (Deno.args.includes("--json")) console.log(JSON.stringify(records, null, 2));
      else {for (const row of records) {
          console.log(
            stripVTControlCharacters(
              `${row.created_at} · #${row.id} · ${row.kind}\n` +
                (Deno.args.includes("--debug") ? JSON.stringify(row.data, null, 2) : formatDiagnostic(
                  {
                    code: row.data.code ?? row.kind,
                    message: row.data.message ?? "",
                  },
                  undefined,
                  row.data.stage,
                )),
            ) + "\n",
          );
        }}
    } finally {
      db.close();
    }
    return;
  }
  if (command === "capability" && args.length === 1) {
    const { capability } = await import("./capability.ts");
    await capability(await Deno.realPath(resolve(args[0])));
    Deno.exit(Deno.exitCode);
  }
  if (!["connect", "init", "check", "run"].includes(command) || args.length > 1) {
    throw new Error(`usage: agc connect|init|check|run [DIRECTORY]`);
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
  await materializeLibraries(path);
  for (const [name, agent] of Object.entries(config.agents)) {
    agents[name] = configureParameters(
      agent,
      await runAgent({
        agent,
        entry: "describe",
        input: "",
        signal: config.limits.observation_ms ? AbortSignal.timeout(config.limits.observation_ms) : undefined,
      }),
    );
    if (command === "init") {
      if (!agents[name].initialize) throw new Error("application does not expose instance initialization");
      await runAgent({ agent: agents[name], entry: agents[name].initialize, input: "{}" });
    }
    if (command === "check") console.log(`${name}: ${agent.program.sourceDir}#${agent.program.entryModule}`);
  }
  if (["init", "check"].includes(command)) return;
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
    console.error(formatDiagnostic(diagnostic(error)));
    Deno.exit(1);
  });
}
