import manifest from "../deno.json" with { type: "json" };
import {
  CapabilityRegistry,
  registerDefaultCapabilities,
  registerDiscordCapabilities,
} from "./capabilities.ts";
import { loadConfigFile, singleTargetConfig, type AgcConfig } from "./config.ts";
import {
  discordInviteUrl,
  LocalCredentialStore,
  readSecret,
  splitCommand,
  validateDiscordToken,
} from "./credentials/mod.ts";
import { DiscordAdapter } from "./discord.ts";
import { AgentHost } from "./host.ts";
import { defaultSyncDbPath } from "./paths.ts";
import { createPolicy } from "./policy.ts";
import { SyncStore } from "./sync.ts";

const USAGE = `Usage:
  agc connect                                             Save & validate Discord bot token
  agc login <name>                                        Save a named secret/API key
  agc run [--config <file>]                               Run targets from config.json
  agc run [--id <dest>] -- <command...>                   Run a single target directly
  agc [--version | --help]

State and credentials live in <os-data-dir>/agc/ (override with AGC_DATA_DIR).
Target command can also be supplied via AGC_TARGET_CMD, AGC_TARGET_ID.`;

type ParsedRun = {
  subcmd: "run";
  config?: string;
  id?: string;
  cmd: string[];
};

type ParsedCli =
  | { subcmd: "help" }
  | { subcmd: "version" }
  | { subcmd: "connect" }
  | { subcmd: "login"; name: string }
  | ParsedRun;

function parseCli(args: string[]): ParsedCli {
  if (args.length === 0) return { subcmd: "run", cmd: [] };
  const first = args[0];
  if (first === "--help" || first === "-h" || first === "help") return { subcmd: "help" };
  if (first === "--version" || first === "-V") return { subcmd: "version" };
  if (first === "connect") return { subcmd: "connect" };
  if (first === "login") {
    if (!args[1]) throw new Error("usage: agc login <name>");
    return { subcmd: "login", name: args[1] };
  }

  let i = first === "run" ? 1 : 0;
  let config: string | undefined;
  let id: string | undefined;
  let cmd: string[] = [];

  while (i < args.length) {
    const a = args[i];
    if (a === "--") {
      cmd = args.slice(i + 1);
      break;
    } else if (a === "--config" && i + 1 < args.length) {
      config = args[i + 1];
      i += 2;
    } else if (a === "--id" && i + 1 < args.length) {
      id = args[i + 1];
      i += 2;
    } else {
      cmd = args.slice(i);
      break;
    }
  }
  return { subcmd: "run", config, id, cmd };
}

function resolveConfig(parsed: ParsedRun, creds: LocalCredentialStore): AgcConfig {
  if (parsed.cmd.length > 0) {
    const allowedRaw = creds.get("DISCORD_ALLOWED_CHANNELS") ?? "";
    const allowed = allowedRaw.split(",").map((s) => s.trim()).filter(Boolean);
    return singleTargetConfig({
      id: parsed.id ?? creds.get("AGC_TARGET_ID"),
      command: parsed.cmd,
      opaUrl: creds.get("OPA_URL"),
      defaultPolicy: creds.get("AGC_DEFAULT_POLICY"),
      restartDelayMs: Number(creds.get("AGC_RESTART_DELAY_MS") ?? "2000") || 2000,
      allowedChannels: allowed.length > 0 ? allowed : undefined,
    });
  }

  const fromFile = loadConfigFile(parsed.config);
  if (fromFile) return fromFile;

  const envCmd = splitCommand(creds.get("AGC_TARGET_CMD") ?? "");
  if (envCmd.length > 0) {
    const allowedRaw = creds.get("DISCORD_ALLOWED_CHANNELS") ?? "";
    const allowed = allowedRaw.split(",").map((s) => s.trim()).filter(Boolean);
    return singleTargetConfig({
      id: parsed.id ?? creds.get("AGC_TARGET_ID"),
      command: envCmd,
      opaUrl: creds.get("OPA_URL"),
      defaultPolicy: creds.get("AGC_DEFAULT_POLICY"),
      restartDelayMs: Number(creds.get("AGC_RESTART_DELAY_MS") ?? "2000") || 2000,
      allowedChannels: allowed.length > 0 ? allowed : undefined,
    });
  }

  throw new Error("missing target command or config.json\n\n" + USAGE);
}

async function main(): Promise<void> {
  const parsed = parseCli(Deno.args);
  if (parsed.subcmd === "help") {
    console.log(USAGE);
    return;
  }
  if (parsed.subcmd === "version") {
    console.log(manifest.version);
    return;
  }

  const creds = new LocalCredentialStore();

  if (parsed.subcmd === "connect") {
    const token = await readSecret("Discord bot token");
    const identity = await validateDiscordToken(token);
    creds.set("DISCORD_BOT_TOKEN", token);
    console.log(`Connected as ${identity.botName} (${identity.bot})`);
    console.log(`Invite URL: ${discordInviteUrl(identity.application)}`);
    return;
  }

  if (parsed.subcmd === "login") {
    const secret = await readSecret(`${parsed.name} secret`);
    creds.set(parsed.name, secret);
    console.log(`Saved credential '${parsed.name}'.`);
    return;
  }

  const cfg = resolveConfig(parsed, creds);
  const syncDbPath = creds.get("AGC_SYNC_DB_PATH") ?? defaultSyncDbPath();
  const sync = new SyncStore(syncDbPath);

  const policy = createPolicy({
    opaUrl: cfg.opa_url ?? creds.get("OPA_URL"),
    defaultMode: cfg.default_policy ?? creds.get("AGC_DEFAULT_POLICY") ?? "allow",
    defaultTarget: cfg.default_target,
    routes: cfg.routes,
  });

  const capabilities = new CapabilityRegistry();
  registerDefaultCapabilities(capabilities);

  const discordToken = creds.get("DISCORD_BOT_TOKEN");
  if (discordToken) {
    registerDiscordCapabilities(capabilities, discordToken);
  }

  const hosts = new Map<string, AgentHost>();
  for (const target of Object.values(cfg.targets)) {
    const host = new AgentHost({
      id: target.id,
      command: target.command,
      allowedOptions: target.options,
      baseConfig: target.config,
      env: target.env,
      allowedImports: target.imports,
      capabilities,
      policy,
      stopMs: target.stop_ms,
      restartDelayMs: target.restart_delay_ms,
    });
    hosts.set(target.id, host);
  }

  // Register peer targets directly as PA imports (no separate proxy layer).
  for (const [peerId, peerHost] of hosts.entries()) {
    const peerHandler = (value: import("@portable-agents/sdk").Json | undefined, ctx: import("./capabilities.ts").CapabilityContext) =>
      peerHost.call({
        value,
        chunks: ctx.chunks.map((c) => ({ item: c.item || undefined, media: c.media, bytes: c.bytes })),
        actor: ctx.actor,
        channel: ctx.channel,
        guild: ctx.guild,
        onEmit: (item) => ctx.emitChunk(item.media, item.bytes, item.item || undefined),
      });
    capabilities.register({
      name: peerId,
      doc: `Invoke peer agent '${peerId}' over Portable Agents.`,
      handler: peerHandler,
    });
  }

  for (const host of hosts.values()) {
    host.start();
    console.log(`[agc] started target (${host.id}): ${host.opts.command.join(" ")}`);
  }
  console.log(`[agc] sync store: ${syncDbPath}`);

  let discord: DiscordAdapter | null = null;
  if (discordToken) {
    const allowedChannels = cfg.allowed_channels && cfg.allowed_channels.length > 0
      ? new Set(cfg.allowed_channels)
      : undefined;
    discord = new DiscordAdapter({
      token: discordToken,
      hosts,
      policy,
      sync,
      allowedChannels,
    });
    discord.start();
    console.log("[agc] Discord Gateway adapter started");
  } else {
    console.log("[agc] DISCORD_BOT_TOKEN not set; run 'agc connect' to enable Discord");
  }

  const shutdown = async () => {
    console.log("[agc] shutting down...");
    discord?.stop();
    await Promise.all([...hosts.values()].map((h) => h.stop()));
    sync.close();
    Deno.exit(0);
  };

  Deno.addSignalListener("SIGINT", () => void shutdown());
  Deno.addSignalListener("SIGTERM", () => void shutdown());

  await new Promise<void>(() => {});
}

if (import.meta.main) {
  main().catch((err) => {
    console.error(`agc: ${err instanceof Error ? err.message : String(err)}`);
    Deno.exit(1);
  });
}
