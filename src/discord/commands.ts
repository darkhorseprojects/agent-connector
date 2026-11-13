import { REST } from "@discordjs/rest";
import type { Agent, Deployment } from "../config.ts";

export async function registerCommand(
  token: string,
  application: string,
  definition: Deployment,
  profiles: Readonly<Record<string, Agent>>,
) {
  const settings = definition.imports.discord!;
  const parameters = Object.values(profiles[definition.profile].parameters).map((field) => field.option);
  const options = [
    { type: 3, name: "prompt", description: "Prompt or standalone Janet block", required: false, max_length: 6000 },
    ...(settings.images ? [{ type: 11, name: "image", description: "Image for the agent", required: false }] : []),
    ...parameters,
  ];
  if (options.length > 25) throw new Error("Discord permits at most 25 command options");
  const discovered = new Map<string, { name: string; description: string; options: unknown[] }>();
  for (const agent of Object.values(profiles)) {
    for (const command of Object.values(agent.commands)) {
      if (["agent", "reset", "abort"].includes(command.name)) {
        throw new Error("Application command collides with Connector command");
      }
      const value = {
        name: command.name,
        description: command.description,
        options: Object.values(command.parameters).map((field) => field.option),
      };
      if (value.options.length > 25) throw new Error("Too many application command options");
      const previous = discovered.get(command.name);
      if (previous && JSON.stringify(previous) !== JSON.stringify(value)) {
        throw new Error("Application command differs across profiles");
      }
      discovered.set(command.name, value);
    }
  }
  const body = [
    { name: "agent", description: "Submit input or change your local options", options },
    { name: "reset", description: "Restore configured options without deleting history" },
    { name: "abort", description: "Cancel your most recently selected work; performed actions are not undone" },
    ...discovered.values(),
  ];
  await new REST({ version: "10", retries: 0 }).setToken(token).put(`/applications/${application}/commands`, { body });
  return new Set(body.map((command) => command.name));
}
