import { REST } from "@discordjs/rest";
import type { Discovery } from "../config.ts";

export function commands(discovery: Discovery) {
  const discord = discovery.imports.discord;
  const paths = !discord
    ? []
    : typeof discord === "object" && "options" in discord
    ? discord.options ?? []
    : Object.keys(discovery.schema);
  const types = { string: 3, integer: 4, boolean: 5 };
  return discovery.commands.map((command) => ({
    name: command.name,
    description: command.description,
    contexts: [0, 1, 2],
    options: command.name === "agent"
      ? [
        { type: 3, name: "prompt", description: "Input for the agent", max_length: 6000 },
        { type: 3, name: "policy", description: "Select an authorized route" },
        ...(discovery.intake?.image_bytes ? [{ type: 11, name: "image", description: "Image input" }] : []),
        ...paths.map((path) => {
          const field = discovery.schema[path];
          if (!field) throw new Error(`Unknown schema path: ${path}`);
          return {
            type: types[field.type],
            name: path.replaceAll(".", "-"),
            description: field.description,
            min_value: field.minimum,
            max_value: field.maximum,
          };
        }),
      ]
      : (command.options ?? []).map((field) => ({
        type: types[field.type],
        name: field.name,
        description: field.description,
        min_value: field.minimum,
        max_value: field.maximum,
      })),
  }));
}
export async function registerCommand(token: string, application: string, discoveries: readonly Discovery[]) {
  const catalogue = new Map<string, ReturnType<typeof commands>[number]>();
  for (const discovery of discoveries) {
    for (const command of commands(discovery)) {
      const previous = catalogue.get(command.name);
      catalogue.set(command.name, {
        ...command,
        options: [...new Map(
          [...(previous?.options ?? []), ...command.options].map((option) => [option.name, option]),
        ).values()],
      });
    }
  }
  const definitions = [...catalogue.values()];
  await new REST({ version: "10", retries: 0 }).setToken(token).put(`/applications/${application}/commands`, {
    body: definitions,
  });
  return new Set(definitions.map(({ name }) => name));
}
