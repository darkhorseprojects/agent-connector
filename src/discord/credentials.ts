import * as Schema from "effect/Schema";
import { keyring } from "../model/auth.ts";
import { OAuth2Scopes, PermissionFlagsBits } from "discord-api-types/v10";
import type { Agent, Parameter } from "../config.ts";

const PERMISSIONS = (
  PermissionFlagsBits.ViewChannel | PermissionFlagsBits.SendMessages | PermissionFlagsBits.ReadMessageHistory |
  PermissionFlagsBits.CreatePublicThreads | PermissionFlagsBits.SendMessagesInThreads |
  PermissionFlagsBits.AddReactions |
  PermissionFlagsBits.EmbedLinks | PermissionFlagsBits.AttachFiles
).toString();
const encoder = new TextEncoder();
const Id = Schema.String.check(Schema.isPattern(/^\d{17,20}$/));
const credential = Schema.decodeUnknownSync(Schema.Struct({
  token: Schema.String.check(Schema.isMaxLength(8192), Schema.isPattern(/^[^\s\0]+$/)),
  application: Id,
  bot: Id,
}));

export type DiscordCredential = Readonly<{ token: string; application: string; bot: string }>;

async function discordKeyring(directory: string) {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(await Deno.realPath(directory)));
  return keyring(new Uint8Array(digest).toHex());
}

export async function loadCredential(directory: string): Promise<DiscordCredential> {
  const source = await (await discordKeyring(directory)).getPassword();
  if (source === undefined) throw new Error("no Discord credential; run 'agc connect' first");
  return credential(JSON.parse(source));
}

export async function saveCredential(directory: string, credential: DiscordCredential): Promise<void> {
  await (await discordKeyring(directory)).setPassword(JSON.stringify(credential));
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
  const { REST } = await import("@discordjs/rest");
  const rest = new REST({ version: "10" }).setToken(token);
  const [user, application] = await Promise.all([rest.get("/users/@me"), rest.get("/oauth2/applications/@me")]);
  const identity = Schema.decodeUnknownSync(Schema.Struct({
    id: Id,
    username: Schema.String.check(Schema.isPattern(/\S/), Schema.isPattern(/^[^\0]+$/)),
  }))(user);
  const app = Schema.decodeUnknownSync(Schema.Struct({ id: Id }))(application);
  return { bot: identity.id, application: app.id, botName: identity.username };
}

export async function registerCommand(
  token: string,
  application: string,
  agents: Readonly<Record<string, Agent>>,
): Promise<void> {
  const { REST } = await import("@discordjs/rest");
  const rest = new REST({ version: "10" }).setToken(token);
  const route = `/applications/${application}/commands` as const;
  const exposed = Object.values(agents);
  const parameters = new Map<string, Parameter>();
  for (const agent of exposed) {
    for (const field of Object.values(agent.parameters)) {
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
      ...(exposed.some((agent) => agent.user)
        ? [{
          name: "save",
          description: "Save a world source file with your own permission",
          options: [
            { type: 3, name: "message", description: "Save message", required: true, max_length: 2048 },
            { type: 4, name: "call", description: "Earlier call to save", min_value: 1 },
            { type: 3, name: "branch", description: "Destination branch", max_length: 256 },
            { type: 3, name: "merge", description: "World source branch to merge", max_length: 256 },
            { type: 5, name: "push", description: "Push to the granted remote" },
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
