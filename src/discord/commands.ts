import { REST } from "@discordjs/rest";
import type { Agent, Deployment } from "../config.ts";

export async function registerCommand(
  token: string,
  application: string,
  definition: Deployment,
  profiles: Readonly<Record<string, Agent>>,
) {
  const fields = new Map<string, Agent["parameters"][string]["option"]>();
  for (const agent of Object.values(profiles)) {
    for (const field of Object.values(agent.parameters)) {
      const previous = fields.get(field.name);
      if (previous && JSON.stringify(previous) !== JSON.stringify(field.option)) {
        throw new Error("Parameter differs across policies");
      }
      fields.set(field.name, field.option);
    }
  }
  const parameters = [...fields.values()];
  const options = [
    {
      type: 3,
      name: "prompt",
      description: "Prompt or standalone Janet/Clojure-labelled Janet block",
      required: false,
      max_length: 6000,
    },
    ...(Object.values(definition.policies).some((policy) => policy.imports.discord?.images)
      ? [{ type: 11, name: "image", description: "Image for the agent", required: false }]
      : []),
    ...parameters,
  ];
  if (options.length > 25) throw new Error("Discord permits at most 25 command options");
  const discovered = new Map<string, { name: string; description: string; options: unknown[] }>();
  for (const agent of Object.values(profiles)) {
    for (const command of Object.values(agent.commands)) {
      if (["agent", "reset"].includes(command.name)) {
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
    { name: "reset", description: "Discard the RAM overlay and restore configured defaults" },
    ...discovered.values(),
  ];
  await new REST({ version: "10", retries: 0 }).setToken(token).put(`/applications/${application}/commands`, { body });
  return new Set(body.map((command) => command.name));
}
