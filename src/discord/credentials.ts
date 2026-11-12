import { z } from "zod";
import { keyring } from "../credentials/keyring.ts";

const Id = z.string().regex(/^\d{17,20}$/);
const Credential = z.strictObject({ token: z.string().max(8192).regex(/^[^\s\0]+$/), application: Id, bot: Id });
export type DiscordCredential = z.infer<typeof Credential>;

export async function loadCredential(handle: string): Promise<DiscordCredential> {
  const source = await (await keyring(`discord:${handle}`)).getPassword();
  if (source === undefined) throw new Error("no Discord credential; run 'agc connect' first");
  return Credential.parse(JSON.parse(source));
}

export async function saveCredential(handle: string, credential: DiscordCredential): Promise<void> {
  await (await keyring(`discord:${handle}`)).setPassword(JSON.stringify(credential));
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
