import { AsyncEntry } from "@napi-rs/keyring";
import { OAuth2Scopes, PermissionFlagsBits, REST } from "discord.js";
import type { Agent } from "../config.ts";

const SERVICE = "io.darkhorseprojects.agent-connector";
const PERMISSIONS = (
  PermissionFlagsBits.ViewChannel | PermissionFlagsBits.SendMessages | PermissionFlagsBits.ReadMessageHistory |
  PermissionFlagsBits.CreatePublicThreads | PermissionFlagsBits.SendMessagesInThreads |
  PermissionFlagsBits.AddReactions |
  PermissionFlagsBits.EmbedLinks | PermissionFlagsBits.AttachFiles
).toString();
const encoder = new TextEncoder();
const snowflake = /^\d{17,20}$/;

export type DiscordCredential = Readonly<{ token: string; application: string; bot: string }>;

async function keyring(directory: string): Promise<AsyncEntry> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(await Deno.realPath(directory)));
  const account = new Uint8Array(digest).toHex();
  return new AsyncEntry(
    SERVICE,
    account,
    Deno.build.os === "linux" ? { linux: { store: "secret-service" } } : undefined,
  );
}

export async function loadCredential(directory: string): Promise<DiscordCredential> {
  const source = await (await keyring(directory)).getPassword();
  if (source === undefined) throw new Error("no Discord credential; run 'agc connect' first");
  let value: unknown;
  try {
    value = JSON.parse(source);
  } catch {
    throw new Error("Discord credential is invalid");
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Discord credential is invalid");
  const credential = value as Record<string, unknown>;
  if (
    typeof credential.token !== "string" || !credential.token || credential.token.length > 8192 ||
    /\s/.test(credential.token) || typeof credential.application !== "string" ||
    !snowflake.test(credential.application) || typeof credential.bot !== "string" || !snowflake.test(credential.bot)
  ) throw new Error("Discord credential is invalid");
  return { token: credential.token, application: credential.application, bot: credential.bot };
}

export async function saveCredential(directory: string, credential: DiscordCredential): Promise<void> {
  await (await keyring(directory)).setPassword(JSON.stringify(credential));
}

export async function readSecret(label: string): Promise<string> {
  if (!Deno.stdin.isTerminal()) throw new Error("secret input requires a terminal");
  await Deno.stdout.write(encoder.encode(`${label}: `));
  const input = new Uint8Array(1);
  const secret: number[] = [];
  Deno.stdin.setRaw(true);
  try {
    while (true) {
      if (await Deno.stdin.read(input) === null) throw new Error("secret input ended unexpectedly");
      const byte = input[0];
      if (byte === 3) throw new DOMException("secret input interrupted", "AbortError");
      if (byte === 10 || byte === 13) break;
      if (byte === 8 || byte === 127) secret.pop();
      else {
        if (byte < 33 || byte > 126 || secret.length === 8192) throw new Error("secret contains invalid input");
        secret.push(byte);
      }
    }
  } finally {
    Deno.stdin.setRaw(false);
    await Deno.stdout.write(encoder.encode("\n"));
  }
  if (!secret.length) throw new Error("token cannot be empty");
  return String.fromCharCode(...secret);
}

export async function validateToken(token: string) {
  const rest = new REST({ version: "10" }).setToken(token);
  const request = async (path: `/${string}`): Promise<Record<string, unknown>> => {
    const value = await rest.get(path);
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`invalid Discord ${path} data`);
    return value as Record<string, unknown>;
  };
  const [user, application] = await Promise.all([request("/users/@me"), request("/oauth2/applications/@me")]);
  const bot = typeof user.id === "string" && snowflake.test(user.id) ? user.id : "";
  const applicationId = typeof application.id === "string" && snowflake.test(application.id) ? application.id : "";
  const name = user.username;
  const botName = typeof name === "string" && name.trim() && !name.includes("\0") ? name : "";
  if (!bot || !applicationId || !botName) throw new Error("Discord identity response is invalid");
  return { bot, application: applicationId, botName };
}

export async function registerCommand(
  token: string,
  application: string,
  agents: Readonly<Record<string, Agent>>,
): Promise<void> {
  const rest = new REST({ version: "10" }).setToken(token);
  const route = `/applications/${application}/commands` as const;
  const exposed = Object.values(agents).filter((agent) => agent.input);
  const parameters = new Map<string, Agent["parameters"][number]>();
  for (const agent of exposed) {
    for (const field of agent.parameters) {
      const previous = parameters.get(field.name);
      if (previous && JSON.stringify(previous) !== JSON.stringify(field)) {
        throw new TypeError(`conflicting /agent option: ${field.name}`);
      }
      parameters.set(field.name, field);
    }
  }
  const options = [
    { type: 3, name: "prompt", description: "Prompt or standalone Janet block", required: false, max_length: 6000 },
    ...(exposed.some((agent) => agent.images)
      ? [{ type: 11, name: "image", description: "Image for the agent", required: false }]
      : []),
    ...[...parameters.values()].map((field) => ({
      type: { string: 3, integer: 4, boolean: 5, number: 10 }[field.type],
      name: field.name,
      description: field.description,
      required: false,
      ...(field.autocomplete ? { autocomplete: true } : {}),
      ...(field.choices ? { choices: field.choices.map((value) => ({ name: value, value })) } : {}),
      ...(field.minimum === undefined ? {} : { min_value: field.minimum }),
      ...(field.maximum === undefined ? {} : { max_value: field.maximum }),
    })),
  ];
  if (options.length > 25) throw new TypeError("Discord permits at most 25 /agent options");
  await rest.put(route, {
    body: [
      ...(exposed.length ? [{ name: "agent", description: "Run the agent or change your settings", options }] : []),
      { name: "reset", description: "Restore ac.yaml settings for your messages here" },
      {
        name: "queue",
        description: "Queue an inquiry or manage requests",
        options: [
          { type: 1, name: "add", description: "Run an inquiry after current work", options },
          { type: 1, name: "list", description: "List your waiting, active or detached requests" },
          {
            type: 1,
            name: "abort",
            description: "Cancel without rolling back performed effects",
            options: [{ type: 3, name: "request", description: "Queued request ID", required: true }],
          },
        ],
      },
      { name: "abort", description: "Interrupt current work without submitting an inquiry" },
      ...(exposed.some((agent) => agent.user?.config.commit === true)
        ? [{
          name: "commit",
          description: "Commit selected world files with your own permission",
          options: [
            { type: 3, name: "paths", description: "Repository paths, one per line", required: true },
            { type: 3, name: "message", description: "Commit message", required: true, max_length: 2048 },
          ],
        }]
        : []),
    ],
  });
}

export function botInviteUrl(application: string): string {
  const query = new URLSearchParams({
    client_id: application,
    permissions: PERMISSIONS,
    scope: `${OAuth2Scopes.Bot} ${OAuth2Scopes.ApplicationsCommands}`,
  });
  return `https://discord.com/oauth2/authorize?${query}`;
}
