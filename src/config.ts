import { isAbsolute, resolve } from "@std/path";
import { parse as parseYaml, stringify as stringifyYaml } from "@std/yaml";
import { z } from "zod";

const Text = z.string().min(1).regex(/^[^\0]+$/);
const Positive = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const Id = Text.regex(/^\d{17,20}$/);
const Routes = z.record(Id, Text).default({});
const ObjectSource = z.record(z.string(), z.unknown());
const ProgramSource = z.strictObject({
  sourceDir: Text,
  entryModule: Text.refine((entry) =>
    !isAbsolute(entry) && !entry.includes("\\") &&
    entry.split("/").every((part) => part && part !== "." && part !== "..")
  ),
  entry: Text,
  dependencies: z.record(Text.regex(/^[^/]+$/), Text).default({}),
  command: z.array(Text).min(1).optional(),
});
const AgentSource = z.strictObject({
  directory: Text.optional(),
  environment: z.record(Text, Text).optional(),
  program: ProgramSource,
  limits: z.strictObject({
    frameBytes: Positive.max(2147483647),
    depth: Positive.min(2).max(2147483647),
    admissionSeconds: z.number().positive(),
  }),
  discord: z.boolean().default(false),
  images: z.boolean().default(false),
  options: z.array(Text).refine((items) => new Set(items).size === items.length).default([]),
  models: z.array(Text.regex(/^openrouter:[A-Za-z0-9][A-Za-z0-9._~:/-]{0,199}$/))
    .refine((items) => new Set(items).size === items.length).default([]),
  config: ObjectSource,
  user: z.strictObject({
    members: z.array(Id).min(1).refine((items) => new Set(items).size === items.length),
    config: ObjectSource,
  }).optional(),
});
const Root = z.strictObject({
  version: z.literal(1),
  concurrency: Positive.default(4),
  limits: z.strictObject({
    pending_requests: Positive.default(32),
    lifetime_ms: Positive.default(600000),
    stop_ms: Positive,
    rpc_bytes: Positive.default(8388608),
    output_messages: Positive.default(32),
    grant_lifetime_ms: Positive.max(2147483647),
  }),
  agents: z.record(Text.regex(/^[a-z0-9_-]{1,32}$/), AgentSource),
  policies: z.strictObject({ members: Routes, channels: Routes, guilds: Routes }),
});
const ProfileField = Text.regex(/^(?!__proto__$|prototype$|constructor$)[A-Za-z_][A-Za-z0-9_-]*$/);
const Parameter = z.strictObject({
  name: Text.regex(/^(?!prompt$|image$)[a-z0-9_-]{1,32}$/),
  path: Text.regex(/^(config|input)(\.(?!(__proto__|prototype|constructor)(\.|$))[A-Za-z_][A-Za-z0-9_-]*)+$/),
  type: z.enum(["string", "integer", "number", "boolean"]),
  default: z.unknown(),
  description: Text.max(100),
  minimum: z.number().optional(),
  maximum: z.number().optional(),
  autocomplete: Text.optional(),
  choices: z.array(Text.max(100)).min(1).max(25)
    .refine((items) => new Set(items).size === items.length).optional(),
}).refine((field) => {
  const bounds = [field.minimum, field.maximum].filter((value) => value !== undefined);
  return !(field.autocomplete && field.type !== "string" ||
    field.choices && (field.type !== "string" || field.autocomplete) ||
    bounds.length && !["integer", "number"].includes(field.type) ||
    field.type === "integer" && bounds.some((value) => !Number.isSafeInteger(value)) ||
    field.minimum !== undefined && field.maximum !== undefined && field.minimum > field.maximum);
}, "invalid parameter constraints");
const Description = z.strictObject({
  input: z.literal("json"),
  output: z.literal("json"),
  durable: z.literal(true),
  record: z.literal(true),
  contract: z.literal("inquiry-v2"),
  profile: z.strictObject({ field: ProfileField, inference: ProfileField.optional() }).optional(),
  parameters: z.array(Parameter),
});
export type Deployment = ReturnType<typeof parseConfig>["agents"][string];
export type Agent = ReturnType<typeof configureParameters>;
export type Limits = z.infer<typeof Root>["limits"];
export type Overrides = readonly (readonly [readonly string[], unknown])[];
export type ConnectorConfig = Omit<ReturnType<typeof parseConfig>, "agents"> & {
  agents: Record<string, Agent>;
  identity: { application: string; bot: string };
};
export type InvocationContext = Readonly<{
  application: string;
  policy: string;
  member: string;
  channel: string;
  guild?: string;
  message: string;
}>;

export function parseConfig(source: string, directory: string, allowEmpty = false) {
  const root = Root.parse(parseYaml(source));
  const agents = Object.fromEntries(
    Object.entries(root.agents).map(([name, input]) => {
      const location = resolve(directory, input.directory ?? ".");
      const agent = {
        ...input,
        directory: location,
        program: {
          ...input.program,
          sourceDir: resolve(location, input.program.sourceDir),
          dependencies: Object.fromEntries(
            Object.entries(input.program.dependencies).map(([name, path]) => [name, resolve(location, path)]),
          ),
        },
        user: input.user ? { ...input.user, config: { ...input.config, ...input.user.config } } : undefined,
      };
      return [name, { ...agent, deployment: JSON.stringify(agent) }];
    }),
  );
  if (!allowEmpty && !Object.keys(agents).length) throw new TypeError("at least one agent must be defined");
  for (const routes of Object.values(root.policies)) {
    for (const selected of Object.values(routes)) {
      if (!Object.hasOwn(agents, selected)) throw new TypeError(`unknown agent: ${selected}`);
    }
  }
  return { ...root, directory, agents };
}

export function emptyConfig(): string {
  return stringifyYaml({
    version: 1,
    limits: { grant_lifetime_ms: 86400000, stop_ms: 5000 },
    agents: {},
    policies: {},
  });
}

export function configureParameters(agent: Deployment, source: unknown) {
  const description = Description.parse(source);
  const profile = description.profile;
  if (agent.user && profile?.inference && agent.user.config[profile.inference] !== false) {
    throw new TypeError("the user view must disable inference; self delegates through the agent view");
  }
  const fields = new Map(description.parameters.map((field) => [field.path, field]));
  if (
    fields.size !== description.parameters.length ||
    new Set(description.parameters.map((field) => field.name)).size !== fields.size
  ) {
    throw new TypeError("duplicate parameter name or path");
  }
  if (agent.options.length + 1 + Number(agent.images) > 25) throw new TypeError("too many Discord options");
  const parameters = Object.fromEntries(agent.options.map((selected) => {
    const field = fields.get(selected);
    if (!field) throw new TypeError(`unknown configured option: ${selected}`);
    const [target, ...path] = field.path.split(".") as ["config" | "input", ...string[]];
    let value: unknown = target === "config" ? agent.config : undefined;
    for (const key of path) {
      value = value && typeof value === "object" ? (value as Record<string, unknown>)[key] : undefined;
    }
    let number = z.number();
    if (field.type === "integer") number = number.int();
    if (field.minimum !== undefined) number = number.min(field.minimum);
    if (field.maximum !== undefined) number = number.max(field.maximum);
    return [field.name, {
      ...field,
      path: [target, ...path] as ["config" | "input", ...string[]],
      default: value ?? field.default,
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
    }];
  }));
  return { ...agent, parameters, profileField: profile?.field };
}

export function optionValues(agent: Agent, values: Readonly<Record<string, unknown>>) {
  const input: Record<string, unknown> = Object.create(null);
  const config: [string[], unknown][] = [];
  for (const [name, supplied] of Object.entries(values)) {
    const field = agent.parameters[name];
    if (!field) throw new TypeError(`unknown option: ${name}`);
    const value = field.schema.parse(supplied);
    const [target, ...path] = field.path;
    if (target === "config") config.push([path, value]);
    else {
      let object = input;
      for (const key of path.slice(0, -1)) object = (object[key] ??= Object.create(null)) as Record<string, unknown>;
      object[path.at(-1)!] = value;
    }
  }
  return { input, config };
}

export function expandTemplate(value: unknown, variables: Readonly<Record<string, unknown>>): unknown {
  if (typeof value === "string") {
    const whole = /^\$\{([^}]+)\}$/.exec(value);
    if (whole) {
      if (!Object.hasOwn(variables, whole[1])) throw new TypeError(`unknown config variable: ${whole[1]}`);
      return variables[whole[1]];
    }
    return value.replace(/\$\{([^}]+)\}/g, (_, name: string) => {
      if (!Object.hasOwn(variables, name)) throw new TypeError(`unknown config variable: ${name}`);
      const selected = variables[name];
      if (typeof selected !== "string") throw new TypeError(`config variable '${name}' is not text`);
      return selected;
    });
  }
  if (Array.isArray(value)) return value.map((item) => expandTemplate(item, variables));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, expandTemplate(item, variables)]));
  }
  return value;
}

export function invocationConfig(
  agent: Deployment & { profileField?: string },
  variables: Readonly<Record<string, unknown>>,
  override: Overrides = [],
  view: "agent" | "user" = "agent",
): Record<string, unknown> {
  const config = expandTemplate((view === "user" ? agent.user! : agent).config, variables) as Record<string, unknown>;
  for (const [path, value] of override) {
    let object = config;
    for (const key of path.slice(0, -1)) object = (object[key] ??= Object.create(null)) as Record<string, unknown>;
    object[path.at(-1)!] = value;
  }
  if (view === "user" && agent.profileField) config[agent.profileField] = invocationConfig(agent, variables, override);
  return config;
}
