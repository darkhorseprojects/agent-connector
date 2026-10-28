import { z } from "zod";
import type { Agent } from "../config.ts";

const encoder = new TextEncoder();
const Id = z.string().regex(/^\d{17,20}$/);
const Credential = z.strictObject({ token: z.string().max(8192).regex(/^[^\s\0]+$/), application: Id, bot: Id });
export type DiscordCredential = z.infer<typeof Credential>;

async function discordKeyring(directory: string) {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(await Deno.realPath(directory)));
  const { AsyncEntry } = await import("@napi-rs/keyring");
  return new AsyncEntry(
    "io.darkhorseprojects.agent-connector",
    new Uint8Array(digest).toHex(),
    Deno.build.os === "linux" ? { linux: { store: "secret-service" } } : undefined,
  );
}

export async function loadCredential(directory: string): Promise<DiscordCredential> {
  const source = await (await discordKeyring(directory)).getPassword();
  if (source === undefined) throw new Error("no Discord credential; run 'agc connect' first");
  return Credential.parse(JSON.parse(source));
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
  const [{ REST }, { API }] = await Promise.all([import("@discordjs/rest"), import("@discordjs/core/http-only")]);
  const api = new API(new REST({ version: "10" }).setToken(token));
  const [user, application] = await Promise.all([
    api.users.getCurrent(),
    api.oauth2.getCurrentBotApplicationInformation(),
  ]);
  return { bot: user.id, application: application.id, botName: user.username };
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
  const parameters = new Map<string, Agent["parameters"][string]["option"]>();
  for (const agent of exposed) {
    for (const field of Object.values(agent.parameters)) {
      const previous = parameters.get(field.name);
      if (previous && JSON.stringify(previous) !== JSON.stringify(field.option)) {
        throw new TypeError(`conflicting /agent option: ${field.name}`);
      }
      parameters.set(field.name, field.option);
    }
  }
  const options = [
    { type: 3, name: "prompt", description: "Prompt or standalone Janet block", required: false, max_length: 6000 },
    ...(exposed.some((agent) => agent.images)
      ? [{ type: 11, name: "image", description: "Image for the agent", required: false }]
      : []),
    ...parameters.values(),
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
          { type: 1, name: "list", description: "List your waiting or active requests" },
          ...["abort", "resume"].map((name) => ({
            type: 1,
            name,
            description: name === "abort"
              ? "Cancel without rolling back performed effects"
              : "Reattach to a detached durable request",
            options: [{ type: 3, name: "request", description: "Request ID", required: true }],
          })),
        ],
      },
      { name: "abort", description: "Interrupt current work without submitting an inquiry" },
      ...(exposed.some((agent) => agent.inspect)
        ? [
          ["views", "Inspect the memory windows used by a model request"],
          ["render", "Download the exact full model request"],
        ].map(([name, description]) => ({
          name,
          description,
          options: [{ type: 4, name: "point", description: "Model-admission event ID", required: true, min_value: 1 }],
        }))
        : []),
      ...(exposed.some((agent) => agent.inspect || agent.user)
        ? [{
          name: "world",
          description: "Inspect, save, discard, switch, or remove a world binding",
          options: [
            {
              type: 1,
              name: "view",
              description: "Show the current world or a historical snapshot",
              options: [{ type: 4, name: "point", description: "Historical event ID", min_value: 1 }],
            },
            ...(exposed.some((agent) => agent.user)
              ? [
                {
                  type: 1,
                  name: "save",
                  description: "Commit changes; rewound worlds fork automatically",
                  options: [{
                    type: 3,
                    name: "message",
                    description: "Commit message",
                    required: true,
                    max_length: 2048,
                  }],
                },
                { type: 1, name: "discard", description: "Restore the last saved commit" },
                {
                  type: 1,
                  name: "remove",
                  description: "Delete a world binding",
                  options: [{ type: 3, name: "name", description: "Binding name", required: true }],
                },
                {
                  type: 1,
                  name: "switch",
                  description: "Switch to a commit; save or discard changes first",
                  options: [{ type: 3, name: "commit", description: "Git commit or revision", required: true }],
                },
              ]
              : []),
          ],
        }]
        : []),
    ],
  });
}

export async function botInviteUrl(application: string): Promise<string> {
  const { OAuth2Scopes, PermissionFlagsBits: p } = await import("discord-api-types/v10");
  const query = new URLSearchParams({
    client_id: application,
    permissions: (p.ViewChannel | p.SendMessages | p.ReadMessageHistory | p.CreatePublicThreads |
      p.SendMessagesInThreads | p.AddReactions | p.EmbedLinks | p.AttachFiles).toString(),
    scope: `${OAuth2Scopes.Bot} ${OAuth2Scopes.ApplicationsCommands}`,
  });
  return `https://discord.com/oauth2/authorize?${query}`;
}
