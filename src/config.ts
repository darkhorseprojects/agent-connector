import { basename } from "node:path";
import type { Json } from "@portable-agents/sdk";
import { defaultConfigPath } from "./paths.ts";

export type TargetConfig = {
  id: string;
  command: string[];
  env?: Record<string, string>;
  imports?: string[];
  options?: string[];
  config?: Record<string, Json>;
  stop_ms?: number;
  restart_delay_ms?: number;
};

export type RouteTable = {
  channels?: Record<string, string>;
  guilds?: Record<string, string>;
  members?: Record<string, string>;
};

export type AgcConfig = {
  opa_url?: string;
  default_policy?: "allow" | "deny";
  default_target?: string;
  targets: Record<string, TargetConfig>;
  routes?: RouteTable;
  allowed_channels?: string[];
};

export function loadConfigFile(path?: string): AgcConfig | null {
  const targetPath = path ?? defaultConfigPath();
  try {
    const raw = Deno.readTextFileSync(targetPath);
    const parsed = JSON.parse(raw) as Partial<AgcConfig>;
    if (!parsed || typeof parsed !== "object" || !parsed.targets || typeof parsed.targets !== "object") {
      throw new Error(`Invalid agc config in ${targetPath}: missing 'targets' map`);
    }
    const targets: Record<string, TargetConfig> = {};
    for (const [id, t] of Object.entries(parsed.targets)) {
      if (!t || !Array.isArray(t.command) || t.command.length === 0) {
        throw new Error(`Invalid target '${id}' in ${targetPath}: missing non-empty 'command' array`);
      }
      targets[id] = {
        id,
        command: t.command.map(String),
        env: t.env && typeof t.env === "object" ? t.env : undefined,
        imports: Array.isArray(t.imports) ? t.imports.map(String) : undefined,
        options: Array.isArray(t.options) ? t.options.map(String) : undefined,
        config: t.config && typeof t.config === "object" && !Array.isArray(t.config)
          ? t.config as Record<string, Json>
          : undefined,
        stop_ms: typeof t.stop_ms === "number" ? t.stop_ms : 5000,
        restart_delay_ms: typeof t.restart_delay_ms === "number" ? t.restart_delay_ms : 2000,
      };
    }
    return {
      opa_url: typeof parsed.opa_url === "string" ? parsed.opa_url : undefined,
      default_policy: parsed.default_policy === "deny" ? "deny" : "allow",
      default_target: typeof parsed.default_target === "string"
        ? parsed.default_target
        : Object.keys(targets)[0],
      targets,
      routes: parsed.routes,
      allowed_channels: Array.isArray(parsed.allowed_channels) ? parsed.allowed_channels.map(String) : undefined,
    };
  } catch (err) {
    if (err instanceof Deno.errors.NotFound) {
      if (path) throw new Error(`Config file not found: ${path}`);
      return null;
    }
    throw err;
  }
}

export function singleTargetConfig(opts: {
  id?: string;
  command: string[];
  opaUrl?: string;
  defaultPolicy?: string;
  restartDelayMs?: number;
  allowedChannels?: string[];
}): AgcConfig {
  const id = opts.id ?? basename(opts.command[0]);
  return {
    opa_url: opts.opaUrl,
    default_policy: opts.defaultPolicy === "deny" ? "deny" : "allow",
    default_target: id,
    targets: {
      [id]: {
        id,
        command: opts.command,
        restart_delay_ms: opts.restartDelayMs ?? 2000,
      },
    },
    allowed_channels: opts.allowedChannels,
  };
}
