import manifest from "../deno.json" with { type: "json" };
import { diagnostic, formatDiagnostic, runAgent } from "./agent.ts";
import { join, resolve } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { keyring, readSecret } from "./credentials.ts";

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
      const key = await readSecret(`${args[0]} API key`);
      await (await keyring(args[0])).setPassword(key);
      console.log(`Stored ${args[0]} API key in the platform keyring.`);
    }
    return;
  }
  if (command === "credential") {
    if (args.length !== 1 || args[0] !== "codex") throw new Error("usage: agc credential codex");
    const { codexCredential } = await import("./codex.ts");
    const credential = await codexCredential();
    console.log(JSON.stringify({
      Authorization: `Bearer ${credential.access}`,
      "ChatGPT-Account-Id": credential.account,
    }));
    return;
  }
  if (command === "create" && args.length === 3 && args[1] === "--from") {
    const { createInstance } = await import("./instance.ts");
    console.log((await createInstance(args[0], resolve(args[2]))).directory);
    return;
  }
  if (command === "incident" && args.length >= 1 && args.length <= 2) {
    const { DatabaseSync } = await import("node:sqlite");
    const directory = await Deno.realPath(resolve(args[1] ?? "."));
    const db = new DatabaseSync(join(directory, ".agc", "requests.db"), { readOnly: true });
    try {
      const request = db.prepare("SELECT admission FROM requests WHERE id=?").get(args[0]);
      if (!request) throw new Error("incident is not retained in this deployment");
      const admission = JSON.parse(request.admission as string);
      const rows = db.prepare(`SELECT r.id,j.key kind,r.created_at,j.value data FROM requests r,json_each(r.facts) j
        WHERE r.id=? AND (? OR j.key IN ('failure','diagnostic'))
        UNION ALL SELECT d.key,'delivery',r.created_at,d.error FROM deliveries d JOIN requests r ON r.id=d.request
        WHERE d.request=? AND d.error IS NOT NULL`).all(
        args[0],
        Number(Deno.args.includes("--debug") || Deno.args.includes("--json")),
        args[0],
      );
      const records = rows.map(({ id, kind, created_at, data }) => ({
        source: "connector",
        id,
        kind,
        created_at,
        data: JSON.parse(data as string),
      }));
      if (admission.persistent) {
        const { parseConfig } = await import("./config.ts");
        const config = parseConfig(await Deno.readTextFile(join(directory, "ac.yaml")), directory);
        const errors = await runAgent({
          agent: config.agents[admission.context.policy],
          context: admission.context,
          entry: "diagnostics",
          input: { request: args[0] },
        }) as typeof records;
        records.push(...errors);
        records.sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
      }
      if (Deno.args.includes("--json")) console.log(JSON.stringify(records, null, 2));
      else {
        for (const row of records) {
          const body = Deno.args.includes("--debug") ? JSON.stringify(row.data, null, 2) : formatDiagnostic(
            { code: row.data.code ?? row.kind, message: row.data.message ?? "" },
            undefined,
            row.data.stage,
          );
          console.log(
            stripVTControlCharacters(`${row.created_at} · ${row.source} #${row.id} · ${row.kind}\n${body}\n`),
          );
        }
      }
    } finally {
      db.close();
    }
    return;
  }
  if (command === "import" && args.length === 4) {
    const { importModule } = await import("./imports.ts");
    await importModule(await Deno.realPath(resolve(args[0])), args[1], args[2], await Deno.realPath(resolve(args[3])));
    Deno.exit(Deno.exitCode);
  }
  if (!["connect", "init", "check", "run"].includes(command) || args.length > 1) {
    throw new Error(`usage: agc connect|init|check|run [DIRECTORY]`);
  }
  const directory = resolve(args[0] ?? ".");
  if (command === "connect") await Deno.mkdir(directory, { recursive: true, mode: 0o700 });
  const path = await Deno.realPath(directory);
  if (Deno.build.os !== "windows" && ((await Deno.stat(path)).mode! & 0o077)) {
    throw new Error("instance directory must be private; run chmod 700 on the instance directory");
  }
  const configPath = join(path, "ac.yaml");
  const { emptyConfig, parseConfig } = await import("./config.ts");
  const { configureInstance } = await import("./instance.ts");
  let source: string;
  try {
    source = await Deno.readTextFile(configPath);
  } catch (error) {
    if (command !== "connect" || !(error instanceof Deno.errors.NotFound)) throw error;
    source = emptyConfig();
    await Deno.writeTextFile(configPath, source, { createNew: true, mode: 0o600 });
  }
  const deployment = parseConfig(source, path, command === "connect");
  const config = await configureInstance(
    deployment,
    deployment.limits.observation_ms ? AbortSignal.timeout(deployment.limits.observation_ms) : undefined,
  );
  const { agents } = config;
  for (const [name, agent] of Object.entries(agents)) {
    if (command === "init") {
      if (!agent.initialize) throw new Error("application does not expose instance initialization");
      await runAgent({ agent, entry: agent.initialize, input: {} });
    }
    if (command === "check") console.log(`${name}: ${agent.module}`);
  }
  if (["init", "check"].includes(command)) return;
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
