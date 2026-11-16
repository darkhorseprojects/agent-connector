import { REST } from "@discordjs/rest";
import type { Deployment } from "../config.ts";

export async function registerCommand(token: string, application: string, commands: Deployment["commands"]) {
  await new REST({ version: "10", retries: 0 }).setToken(token).put(`/applications/${application}/commands`, {
    body: commands,
  });
  return new Set(commands.map(({ name }) => name));
}
