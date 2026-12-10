import { dirname } from "node:path";
import { defaultCredentialsPath } from "../paths.ts";

const DISCORD_API = "https://discord.com/api/v10";
const encoder = new TextEncoder();

export interface CredentialStore {
  get(name: string): string | undefined;
  require(name: string): string;
  set(name: string, value: string): void;
}

export class LocalCredentialStore implements CredentialStore {
  private readonly filePath: string;
  private cache: Record<string, string>;

  constructor(filePath = defaultCredentialsPath()) {
    this.filePath = filePath;
    this.cache = this.loadFile();
  }

  private loadFile(): Record<string, string> {
    try {
      const parsed = JSON.parse(Deno.readTextFileSync(this.filePath));
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? parsed as Record<string, string>
        : {};
    } catch {
      return {};
    }
  }

  get(name: string): string | undefined {
    const envVal = Deno.env.get(name)?.trim();
    if (envVal) return envVal;
    const stored = this.cache[name]?.trim();
    return stored && stored.length > 0 ? stored : undefined;
  }

  require(name: string): string {
    const val = this.get(name);
    if (!val) throw new Error(`Missing required credential '${name}'. Set env var or run 'agc connect' / 'agc login'.`);
    return val;
  }

  set(name: string, value: string): void {
    this.cache[name] = value.trim();
    Deno.mkdirSync(dirname(this.filePath), { recursive: true });
    Deno.writeTextFileSync(this.filePath, JSON.stringify(this.cache, null, 2) + "\n", { mode: 0o600 });
  }
}

export async function readSecret(label: string): Promise<string> {
  if (!Deno.stdin.isTerminal()) throw new Error("secret input requires an interactive terminal");
  await Deno.stdout.write(encoder.encode(`${label}: `));
  const buf = new Uint8Array(1);
  const chars: number[] = [];
  Deno.stdin.setRaw(true);
  try {
    while (true) {
      if (await Deno.stdin.read(buf) === null) throw new Error("secret input ended unexpectedly");
      const b = buf[0];
      if (b === 3) throw new Error("interrupted");
      if (b === 10 || b === 13) break;
      if (b === 8 || b === 127) chars.pop();
      else if (b >= 33 && b <= 126 && chars.length < 8192) chars.push(b);
    }
  } finally {
    Deno.stdin.setRaw(false);
    await Deno.stdout.write(encoder.encode("\n"));
  }
  if (!chars.length) throw new Error("secret cannot be empty");
  return String.fromCharCode(...chars);
}

export type DiscordIdentity = {
  bot: string;
  application: string;
  botName: string;
};

export async function validateDiscordToken(token: string): Promise<DiscordIdentity> {
  const headers = { authorization: `Bot ${token}` };
  const [userRes, appRes] = await Promise.all([
    fetch(`${DISCORD_API}/users/@me`, { headers }),
    fetch(`${DISCORD_API}/oauth2/applications/@me`, { headers }),
  ]);
  if (!userRes.ok) throw new Error(`Discord token validation failed (HTTP ${userRes.status})`);
  if (!appRes.ok) throw new Error(`Discord application lookup failed (HTTP ${appRes.status})`);
  const user = await userRes.json() as { id: string; username: string };
  const app = await appRes.json() as { id: string };
  return { bot: user.id, application: app.id, botName: user.username };
}

export function discordInviteUrl(applicationId: string): string {
  // ViewChannel | SendMessages | ReadMessageHistory | CreatePublicThreads | SendMessagesInThreads | AddReactions | EmbedLinks | AttachFiles
  const perms = (1n << 10n) | (1n << 11n) | (1n << 16n) | (1n << 35n) | (1n << 38n) | (1n << 6n) | (1n << 14n) | (1n << 15n);
  const query = new URLSearchParams({
    client_id: applicationId,
    permissions: perms.toString(),
    scope: "bot applications.commands",
  });
  return `https://discord.com/oauth2/authorize?${query}`;
}

export function splitCommand(raw: string): string[] {
  const parts: string[] = [];
  let cur = "";
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (/\s/.test(ch)) {
      if (cur.length > 0) {
        parts.push(cur);
        cur = "";
      }
    } else cur += ch;
  }
  if (cur.length > 0) parts.push(cur);
  return parts;
}
