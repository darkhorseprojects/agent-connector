import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import { homedir } from "node:os";
import { parse as parseYaml, stringify as stringifyYaml } from "@std/yaml";
import { z } from "zod";

export const dataDirectory = join(
  Deno.build.os === "windows"
    ? Deno.env.get("LOCALAPPDATA")!
    : Deno.build.os === "darwin"
    ? join(homedir(), "Library", "Application Support")
    : Deno.env.get("XDG_DATA_HOME") ?? join(homedir(), ".local", "share"),
  "agc",
);
const Text = z.string().min(1).regex(/^[^\0]+$/);
const Positive = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const Id = Text.regex(/^\d{17,20}$/);
const Name = Text.regex(/^(?!__proto__$|prototype$|constructor$)[a-z][a-z0-9_-]{0,31}$/);
const ObjectSource = z.record(z.string(), z.unknown());
const Root = z.strictObject({
  version: z.literal(1),
  handle: Text.optional(),
  module: Text,
  directory: Text.default("."),
  environment: z.record(Text, Text).optional(),
  transport: z.strictObject({ "frame-bytes": Positive.max(2147483647), "admission-seconds": z.number().positive() }),
  limits: z.strictObject({
    observation_ms: z.number().int().min(0).max(2147483647).default(0),
    stop_ms: Positive,
    rpc_bytes: Positive.default(8388608),
    web_ms: Positive.max(2147483647).default(150000),
    output_messages: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(0),
    grant_lifetime_ms: z.number().int().min(0).max(2147483647).default(86400000),
  }),
  profile: Name,
  config: ObjectSource,
  profiles: z.record(Name, ObjectSource),
  imports: z.strictObject({
    exa: z.literal(true).optional(),
    tinyfish: z.literal(true).optional(),
    discord: z.strictObject({ images: z.boolean().default(false), options: z.array(Name).default([]) }).optional(),
    agents: z.record(
      Name.refine((name) => !["discord", "exa", "tinyfish"].includes(name)),
      z.strictObject({ directory: Text, bindings: z.array(Name) }),
    ).default({}),
  }),
  exports: z.record(
    Name,
    z.strictObject({
      method: Text,
      profile: Name,
      callers: z.array(Text),
      documentation: Text,
    }),
  ).default({}),
  routes: z.strictObject({
    members: z.record(Id, z.strictObject({ profile: Name, execute: Name.optional() })).default({}),
    channels: z.record(
      Id,
      z.strictObject({
        profile: Name.optional(),
        methods: z.array(z.enum([
          "list-messages",
          "get-message",
          "create-message",
          "edit-message",
          "delete-message",
          "add-reaction",
          "remove-reaction",
        ])).default([]),
      }),
    ).default({}),
    guilds: z.record(Id, Name).default({}),
  }),
});
export const Parameter = z.strictObject({
  name: Name,
  type: z.enum(["string", "integer", "number", "boolean"]),
  default: z.unknown().optional(),
  description: Text.max(100),
  minimum: z.number().optional(),
  maximum: z.number().optional(),
  autocomplete: Name.optional(),
  choices: z.array(Text.max(100)).min(1).max(25).optional(),
});
const Description = z.strictObject({
  history: Positive,
  retain: z.boolean(),
  inputs: z.array(z.enum(["text", "code"])),
  parameters: z.array(Parameter),
  commands: z.array(z.strictObject({ name: Name, description: Text.max(100), parameters: z.array(Parameter) })),
});
export type Deployment = Awaited<ReturnType<typeof readConfig>>;
export type Agent = ReturnType<typeof configureParameters>;
export type Limits = z.infer<typeof Root>["limits"];
export type Overrides = Readonly<Record<string, unknown>>;
export type ConnectorConfig = {
  definition: Deployment;
  profiles: Record<string, Agent>;
  identity: { application: string; bot: string };
};
export type InvocationContext = Readonly<{
  application: string;
  policy: string;
  member: string;
  channel: string;
  guild?: string;
  message: string;
  parent?: string;
}>;

export async function readConfig(instance: string, initialize = false) {
  instance = await Deno.realPath(instance);
  const path = join(instance, "ac.yaml");
  using file = await Deno.open(path, { read: true, write: initialize });
  await file.lock(initialize);
  const document = parseYaml(await Deno.readTextFile(path)) as Record<string, unknown>;
  const root = Root.parse(document);
  const missing = root.handle === undefined;
  if (!root.handle) {
    if (!initialize) throw new TypeError("agent needs a handle in its own ac.yaml");
    root.handle = crypto.randomUUID();
  }
  const directory = await Deno.realPath(resolve(instance, root.directory));
  for (
    const name of [
      root.profile,
      ...Object.values(root.routes.guilds),
      ...Object.values(root.routes.channels).map((route) => route.profile),
      ...Object.values(root.routes.members).flatMap((route) => [route.profile, route.execute]),
      ...Object.values(root.exports).map((binding) => binding.profile),
    ]
  ) {
    if (name !== undefined && !Object.hasOwn(root.profiles, name)) throw new TypeError(`unknown profile: ${name}`);
  }
  for (const binding of Object.values(root.exports)) {
    if (binding.method === "app/open" || binding.method === "app/observe") {
      throw new Error("owner bindings cannot be exported");
    }
  }
  const definition = {
    ...root,
    handle: root.handle,
    instance,
    directory,
    module: resolve(instance, root.module),
    environment: expandTemplate(root.environment, { directory, instance }) as Record<string, string> | undefined,
    imports: {
      ...root.imports,
      agents: Object.fromEntries(
        Object.entries(root.imports.agents).map((
          [name, peer],
        ) => [name, { ...peer, directory: Deno.realPathSync(resolve(instance, peer.directory)) }]),
      ),
    },
  };
  const { routes: _routes, ...authority } = definition;
  const deployment = createHash("sha256").update(
    JSON.stringify(
      authority,
      (_key, value: unknown) =>
        value && typeof value === "object" && !Array.isArray(value)
          ? Object.fromEntries(
            Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0),
          )
          : value,
    ),
  ).digest("hex");
  if (missing) {
    await Deno.writeTextFile(path, stringifyYaml({ ...document, handle: root.handle }));
    await file.sync();
  }
  return { ...definition, deployment };
}

export function parameter(field: z.infer<typeof Parameter>) {
  let number = z.number();
  if (field.type === "integer") number = number.int();
  if (field.minimum !== undefined) number = number.min(field.minimum);
  if (field.maximum !== undefined) number = number.max(field.maximum);
  return {
    ...field,
    schema: field.type === "string"
      ? field.choices ? z.enum(field.choices) : z.string()
      : field.type === "boolean"
      ? z.boolean()
      : number,
    option: {
      type: { string: 3, integer: 4, boolean: 5, number: 10 }[field.type],
      name: field.name,
      description: field.description,
      required: false,
      autocomplete: field.autocomplete ? true : undefined,
      choices: field.choices?.map((value) => ({ name: value, value })),
      min_value: field.minimum,
      max_value: field.maximum,
    },
  };
}
export function configureParameters(definition: Deployment, name: string, source: unknown) {
  const description = Description.parse(source);
  const fields = new Map(description.parameters.map((field) => [field.name, field]));
  if (fields.size !== description.parameters.length) throw new TypeError("duplicate parameter name");
  const parameters = Object.fromEntries((definition.imports.discord?.options ?? []).map((name) => {
    const field = fields.get(name);
    if (!field) throw new TypeError(`unknown configured option: ${name}`);
    if (["prompt", "image"].includes(name)) throw new Error("reserved command parameter");
    return [name, parameter(field)];
  }));
  const commands = Object.fromEntries(
    description.commands.map((
      command,
    ) => [command.name, {
      ...command,
      parameters: Object.fromEntries(command.parameters.map((field) => [field.name, parameter(field)])),
    }]),
  );
  if (Object.keys(commands).length !== description.commands.length) throw new Error("duplicate application command");
  return { ...description, definition, name, parameters, commands };
}
export function expandTemplate(value: unknown, variables: Readonly<Record<string, unknown>>): unknown {
  if (typeof value === "string") {
    return value.replace(/\$\{([^}]+)\}/g, (_, name: string) => {
      if (!Object.hasOwn(variables, name) || typeof variables[name] !== "string") {
        throw new TypeError(`unknown text variable: ${name}`);
      }
      return variables[name] as string;
    });
  }
  if (Array.isArray(value)) return value.map((item) => expandTemplate(item, variables));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, expandTemplate(item, variables)]));
  }
  return value;
}
export function invocationOptions(agent: Agent, overrides: Overrides = {}) {
  return Object.fromEntries(
    Object.entries(overrides).map(([name, value]) => {
      const field = agent.parameters[name];
      if (!field) throw new TypeError(`unknown option: ${name}`);
      return [name, field.schema.parse(value)];
    }),
  );
}
