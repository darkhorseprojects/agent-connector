import { z } from "zod";
import type { APIApplicationCommandBasicOption } from "discord-api-types/v10";
import type { Agent } from "../config.ts";
import { keyring } from "../credentials.ts";

const Id = z.string().regex(/^\d{17,20}$/);
const Credential = z.strictObject({ token: z.string().max(8192).regex(/^[^\s\0]+$/), application: Id, bot: Id });
export type DiscordCredential = z.infer<typeof Credential>;
const point = {
  type: 4 as const,
  name: "point",
  description: "Model-admission event ID",
  required: true,
  min_value: 1,
};
export const inspections: Record<string, {
  permission: "inspect" | "world" | "user";
  description: string;
  options?: APIApplicationCommandBasicOption[];
}> = {
  views: {
    permission: "inspect",
    description: "Inspect memory composition, windows, or summaries",
    options: [point, {
      type: 3,
      name: "mode",
      description: "Memory windows or summary sources",
      choices: ["memory", "summaries"].map((name) => ({ name, value: name })),
    }],
  },
  render: { permission: "inspect", description: "Download readable and exact model requests", options: [point] },
  "world view": {
    permission: "world",
    description: "Show the current world or a historical snapshot",
    options: [{ ...point, description: "Historical event ID", required: false }],
  },
  "world save": {
    permission: "user",
    description: "Commit changes; rewound worlds fork automatically",
    options: [{ type: 3, name: "message", description: "Commit message", required: true, max_length: 2048 }],
  },
  "world discard": { permission: "user", description: "Restore the last saved commit" },
  "world remove": {
    permission: "user",
    description: "Delete a world binding",
    options: [{ type: 3, name: "name", description: "Binding name", required: true }],
  },
  "world switch": {
    permission: "user",
    description: "Switch to a commit; save or discard changes first",
    options: [{ type: 3, name: "commit", description: "Git commit or revision", required: true }],
  },
};

export async function loadCredential(directory: string): Promise<DiscordCredential> {
  const source = await (await keyring(await Deno.realPath(directory))).getPassword();
  if (source === undefined) throw new Error("no Discord credential; run 'agc connect' first");
  return Credential.parse(JSON.parse(source));
}

export async function saveCredential(directory: string, credential: DiscordCredential): Promise<void> {
  await (await keyring(await Deno.realPath(directory))).setPassword(JSON.stringify(credential));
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

export async function registerCommand(token: string, application: string, agents: Readonly<Record<string, Agent>>) {
  const { REST } = await import("@discordjs/rest");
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
  const available = Object.entries(inspections).filter(([, command]) =>
    exposed.some((agent) =>
      command.permission === "user" ? agent.user : agent.inspect || command.permission === "world" && agent.user
    )
  );
  const world = available.filter(([name]) => name.startsWith("world ")).map(([name, command]) => ({
    type: 1,
    name: name.slice(6),
    description: command.description,
    options: command.options,
  }));
  const body = [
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
    ...available.filter(([name]) => !name.includes(" ")).map(([name, command]) => ({
      name,
      description: command.description,
      options: command.options,
    })),
    ...(world.length
      ? [{ name: "world", description: "Inspect, save, discard, switch, or remove a world binding", options: world }]
      : []),
  ];
  await new REST({ version: "10" }).setToken(token).put(`/applications/${application}/commands`, { body });
  return new Set(body.map((command) => command.name));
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
