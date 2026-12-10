import { CapabilityRegistry, registerDefaultCapabilities } from "./capabilities.ts";
import { EnvCredentials, splitCommand } from "./credentials/mod.ts";
import { DiscordAdapter } from "./discord.ts";
import { AgentHost } from "./host.ts";
import { createPolicy } from "./policy.ts";
import { SyncStore } from "./sync.ts";

async function main(): Promise<void> {
  const creds = new EnvCredentials();

  const targetCmdRaw = creds.get("AGC_TARGET_CMD") ?? "elu --ext ../elu-sqlite/zig-out/lib/libelu_sqlite.so src/main.elu";
  const targetCwd = creds.get("AGC_TARGET_CWD") ?? "../zinc";
  const targetCmd = splitCommand(targetCmdRaw);
  const syncDbPath = creds.get("AGC_SYNC_DB_PATH") ?? "./agc-sync.db";
  const restartDelayMs = Number(creds.get("AGC_RESTART_DELAY_MS") ?? "2000");

  const policy = createPolicy(
    creds.get("OPA_URL"),
    creds.get("AGC_DEFAULT_POLICY") ?? "allow",
  );

  const capabilities = new CapabilityRegistry();
  registerDefaultCapabilities(capabilities);

  const sync = new SyncStore(syncDbPath);
  const host = new AgentHost({
    command: targetCmd,
    cwd: targetCwd,
    capabilities,
    policy,
    restartDelayMs: Number.isFinite(restartDelayMs) ? restartDelayMs : 2000,
  });

  host.start();
  console.log(`[agc] started target: ${targetCmd.join(" ")}`);

  let discord: DiscordAdapter | null = null;
  const discordToken = creds.get("DISCORD_BOT_TOKEN");
  if (discordToken) {
    const allowedRaw = creds.get("DISCORD_ALLOWED_CHANNELS") ?? "";
    const allowedChannels = new Set(
      allowedRaw
        .split(",")
        .map((s) => s.trim())
        .filter((s) => s.length > 0),
    );
    discord = new DiscordAdapter({
      token: discordToken,
      host,
      sync,
      allowedChannels,
    });
    discord.start();
    console.log("[agc] Discord Gateway adapter connected");
  } else {
    console.log("[agc] DISCORD_BOT_TOKEN not set; running host supervisor without Discord adapter");
  }

  const shutdown = async () => {
    console.log("[agc] shutting down...");
    discord?.stop();
    await host.stop();
    sync.close();
    Deno.exit(0);
  };

  Deno.addSignalListener("SIGINT", () => void shutdown());
  Deno.addSignalListener("SIGTERM", () => void shutdown());

  // Keep process alive until signal.
  await new Promise<void>(() => {});
}

if (import.meta.main) {
  await main();
}
