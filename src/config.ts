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
const Limits = z.strictObject({
  observation_ms: z.number().int().min(0).max(2147483647).default(0),
  stop_ms: Positive,
  rpc_bytes: Positive.default(8388608),
  web_ms: Positive.max(2147483647).default(150000),
  output_messages: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(0),
  grant_lifetime_ms: z.number().int().min(0).max(2147483647).default(86400000),
});
const Methods = z.enum([
  "list-messages",
  "get-message",
  "create-message",
  "edit-message",
  "delete-message",
  "add-reaction",
  "remove-reaction",
]);
const Policy = z.strictObject({
  handle: Text.optional(),
  module: Text,
  directory: Text.default("."),
  environment: z.record(Text, Text).optional(),
  transport: z.strictObject({ "frame-bytes": Positive.max(2147483647), "admission-seconds": z.number().positive() }),
  limits: Limits,
  config: z.record(z.string(), z.unknown()),
  imports: z.strictObject({
    exa: z.literal(true).optional(),
    tinyfish: z.literal(true).optional(),
    discord: z.strictObject({
      images: z.boolean().default(false),
      options: z.array(Name).default([]),
      methods: z.array(Methods),
      channels: z.array(Id).default([]),
    }).optional(),
    agents: z.record(
      Name.refine((name) => !["discord", "exa", "tinyfish"].includes(name)),
      z.strictObject({ directory: Text, bindings: z.array(Name) }),
    ).default({}),
  }),
  exports: z.record(Name, z.strictObject({ method: Text, callers: z.array(Text), documentation: Text })).default({}),
});
const Root = z.strictObject({
  version: z.literal(1),
  policies: z.record(Name, Policy),
  routes: z.strictObject({
    members: z.record(Id, Name).default({}),
    channels: z.record(Id, Name).default({}),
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
  inputs: z.array(z.enum(["text", "code"])),
  parameters: z.array(Parameter),
  commands: z.array(z.strictObject({ name: Name, description: Text.max(100), parameters: z.array(Parameter) })),
});
export type Deployment = Awaited<ReturnType<typeof readConfig>>;
export type Agent = ReturnType<typeof configureParameters>;
export type Limits = z.infer<typeof Limits>;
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
  const document = parseYaml(await Deno.readTextFile(path)) as { policies: Record<string, { handle?: string }> };
  const root = Root.parse(document);
  const profile = Object.keys(root.policies)[0];
  if (!profile) throw new Error("At least one policy is required");
  const identity = Object.values(root.policies).map((policy) => policy.handle).find((handle) => handle !== undefined) ??
    (initialize ? crypto.randomUUID() : undefined);
  if (!identity) throw new Error("Policies require an agent handle; run init first");
  let changed = false;
  for (const policy of Object.values(root.policies)) {
    if (!policy.handle) {
      if (!initialize) throw new Error("Policy needs an agent handle");
      policy.handle = identity;
      changed = true;
    }
    const directory = await Deno.realPath(resolve(instance, policy.directory));
    policy.module = resolve(instance, policy.module);
    policy.directory = directory;
    policy.environment = expandTemplate(policy.environment, { instance, directory }) as typeof policy.environment;
    policy.config = expandTemplate(policy.config, { instance, directory }) as typeof policy.config;
    for (const peer of Object.values(policy.imports.agents)) {
      peer.directory = await Deno.realPath(resolve(instance, peer.directory));
    }
    for (const binding of Object.values(policy.exports)) {
      if (["app/open", "app/observe"].includes(binding.method)) throw new Error("Owner methods cannot be exported");
    }
  }
  const first = root.policies[profile];
  for (const policy of Object.values(root.policies)) {
    if (
      JSON.stringify([policy.handle, policy.module, policy.directory, policy.environment, policy.transport]) !==
        JSON.stringify([first.handle, first.module, first.directory, first.environment, first.transport])
    ) {
      throw new Error("Policies in one installation must select the same Janet agent runtime");
    }
  }
  for (const table of Object.values(root.routes)) {
    for (const name of Object.values(table)) {
      if (!Object.hasOwn(root.policies, name)) throw new Error(`Unknown policy: ${name}`);
    }
  }
  const exports: Record<string, z.infer<typeof Policy>["exports"][string] & { profile: string }> = {};
  for (const [name, policy] of Object.entries(root.policies)) {
    for (const [binding, value] of Object.entries(policy.exports)) {
      if (Object.hasOwn(exports, binding)) throw new Error(`Duplicate export: ${binding}`);
      exports[binding] = { ...value, profile: name };
    }
  }
  const deployment = createHash("sha256").update(
    JSON.stringify(
      root.policies,
      (_key, value: unknown) =>
        value && typeof value === "object" && !Array.isArray(value)
          ? Object.fromEntries(
            Object.entries(value).sort(([a], [b]) => a.localeCompare(b)),
          )
          : value,
    ),
  ).digest("hex");
  if (changed) {
    for (const policy of Object.values(document.policies)) policy.handle ??= identity;
    await Deno.writeTextFile(path, stringifyYaml(document));
    await file.sync();
  }
  return {
    ...first,
    handle: identity,
    instance,
    profile,
    policies: root.policies,
    routes: root.routes,
    exports,
    deployment,
  };
}
export function parameter(field: z.infer<typeof Parameter>) {
  let number = field.type === "integer" ? z.number().int() : z.number();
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
  if (fields.size !== description.parameters.length) throw new Error("Duplicate parameter name");
  const policy = definition.policies[name];
  const parameters = Object.fromEntries((policy.imports.discord?.options ?? []).map((name) => {
    const field = fields.get(name);
    if (!field || ["prompt", "image"].includes(name)) throw new Error(`Invalid configured option: ${name}`);
    return [name, parameter(field)];
  }));
  const commands = Object.fromEntries(description.commands.map((command) => [command.name, {
    ...command,
    parameters: Object.fromEntries(command.parameters.map((field) => [field.name, parameter(field)])),
  }]));
  if (Object.keys(commands).length !== description.commands.length) throw new Error("Duplicate command");
  return { ...description, definition, policy, name, parameters, commands };
}
export function expandTemplate(value: unknown, variables: Readonly<Record<string, unknown>>): unknown {
  if (typeof value === "string") {
    return value.replace(/\$\{([^}]+)\}/g, (_, name: string) => {
      if (!Object.hasOwn(variables, name) || typeof variables[name] !== "string") {
        throw new TypeError(`Unknown text variable: ${name}`);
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
      if (!field) throw new TypeError(`Unknown option: ${name}`);
      return [name, field.schema.parse(value)];
    }),
  );
}
