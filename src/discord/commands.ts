import { REST } from "@discordjs/rest";
import type { Host } from "../host.ts";

type Description = Awaited<ReturnType<Host["describe"]>>;

export function commands(discovery: Description) {
  const paths = Object.keys(discovery.options);
  if (new Set(["prompt", "policy", "image", ...paths.map((p) => p.replaceAll(".", "-"))]).size !== paths.length + 3) {
    throw new Error("Conflicting Discord setting name");
  }
  if (discovery.commands.some((c) => c.name === "reset" || c.name === "agent")) {
    throw new Error("Reserved Discord command name");
  }
  const types: Record<string, number> = { string: 3, integer: 4, boolean: 5 };
  return [...discovery.commands, { name: "agent", description: "Invoke or change personal settings", options: [] }, {
    name: "reset",
    description: "Discard personal settings",
    options: [],
  }].map((command) => ({
    name: command.name,
    description: command.description,
    contexts: [0, 1, 2],
    options: command.name === "agent"
      ? [
        { type: 3, name: "prompt", description: "Input for the agent", max_length: 6000 },
        { type: 3, name: "policy", description: "Select an authorized route" },
        ...(discovery.intake?.image_bytes ? [{ type: 11, name: "image", description: "Image input" }] : []),
        ...paths.map((path) => {
          const field = discovery.options[path];
          if (!/^[a-z0-9_-]{1,32}$/.test(path.replaceAll(".", "-"))) {
            throw new Error(`Invalid Discord option name: ${path}`);
          }
          return {
            type: types[field.type],
            name: path.replaceAll(".", "-"),
            description: field.description ?? path,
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
export async function registerCommand(token: string, application: string, discoveries: readonly Description[]) {
  const catalogue = new Map<string, ReturnType<typeof commands>[number]>();
  const paths = new Map<string, string>();
  for (const discovery of discoveries) {
    for (const path of Object.keys(discovery.options)) {
      const name = path.replaceAll(".", "-");
      if (paths.has(name) && paths.get(name) !== path) throw new Error(`Conflicting Discord option: ${name}`);
      paths.set(name, path);
    }
    for (const command of commands(discovery)) {
      const previous = catalogue.get(command.name);
      for (const option of command.options) {
        const existing = previous?.options.find((o) => o.name === option.name);
        if (existing && JSON.stringify(existing) !== JSON.stringify(option)) {
          throw new Error(`Conflicting /${command.name} option ${option.name}`);
        }
      }
      catalogue.set(command.name, {
        ...command,
        options: [...new Map(
          [...(previous?.options ?? []), ...command.options].map((option) => [option.name, option]),
        ).values()],
      });
    }
  }
  const definitions = [...catalogue.values()];
  if (definitions.some((command) => command.options.length > 25)) {
    throw new Error("Discord permits 25 options per command");
  }
  await new REST({ version: "10", retries: 0 }).setToken(token).put(`/applications/${application}/commands`, {
    body: definitions,
  });
  return { names: new Set(definitions.map(({ name }) => name)), paths };
}
