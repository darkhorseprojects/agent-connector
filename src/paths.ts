import { homedir } from "node:os";
import { join } from "node:path";

export function agcDataDir(): string {
  const override = Deno.env.get("AGC_DATA_DIR")?.trim();
  if (override) return override;

  if (Deno.build.os === "windows") {
    const localAppData = Deno.env.get("LOCALAPPDATA")?.trim();
    if (!localAppData) {
      throw new Error("LOCALAPPDATA is not set; set AGC_DATA_DIR to choose the agc data directory");
    }
    return join(localAppData, "agc");
  }

  if (Deno.build.os === "darwin") {
    return join(homedir(), "Library", "Application Support", "agc");
  }

  const xdgData = Deno.env.get("XDG_DATA_HOME")?.trim();
  return join(xdgData || join(homedir(), ".local", "share"), "agc");
}

export function defaultSyncDbPath(): string {
  return join(agcDataDir(), "sync.db");
}

export function defaultConfigPath(): string {
  return join(agcDataDir(), "config.json");
}

export function defaultCredentialsPath(): string {
  return join(agcDataDir(), "credentials.json");
}
