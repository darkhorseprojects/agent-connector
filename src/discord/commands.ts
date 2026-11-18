import { REST } from "@discordjs/rest";
import { z } from "zod";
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
      : [
        ...(command.reference ? [{ type: 4, name: "reference", description: "Selected ancestry point" }] : []),
        ...(command.node ? [{ type: 3, name: "node", description: "Exact subtree address: event:slot" }] : []),
        ...(command.options ?? []).map((field) => ({
          type: types[field.type],
          name: field.name,
          description: field.description,
        })),
      ],
  }));
}
export function configure(discovery: Discovery, supplied: unknown, overrides: Record<string, unknown>) {
  const config = structuredClone(z.record(z.string(), z.unknown()).parse(supplied));
  const discord = discovery.imports.discord;
  const paths = !discord
    ? []
    : typeof discord === "object" && "options" in discord
    ? discord.options ?? []
    : Object.keys(discovery.schema);
  for (const [name, value] of Object.entries(overrides)) {
    const path = paths.find((path) => path.replaceAll(".", "-") === name);
    if (!path) throw new Error(`Option is not exposed: ${name}`);
    const field = discovery.schema[path];
    let schema = field.type === "boolean"
      ? z.boolean()
      : field.type === "string"
      ? z.string().min(1)
      : z.number().int();
    if (schema instanceof z.ZodNumber) {
      if (field.minimum !== undefined) schema = schema.min(field.minimum);
      if (field.maximum !== undefined) schema = schema.max(field.maximum);
    }
    schema.parse(value);
    const keys = path.split(".");
    let target = config;
    for (const key of keys.slice(0, -1)) {
      const child = z.record(z.string(), z.unknown()).parse(target[key] ?? {});
      target[key] = child;
      target = child;
    }
    const key = keys.at(-1)!;
    if (
      typeof target[key] === "number" && typeof value === "number" && !["path", "from", "memory"].includes(path) &&
      value > target[key]
    ) {
      throw new Error(`Option exceeds policy bound: ${name}`);
    }
    target[key] = value;
  }
  return config;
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
