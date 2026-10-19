import { isAbsolute, resolve } from "@std/path";
import { parse as parseYaml, stringify as stringifyYaml } from "@std/yaml";
import * as Schema from "effect/Schema";

const snowflake = /^\d{17,20}$/;
const Text = Schema.String.check(Schema.isMinLength(1), Schema.isPattern(/^[^\0]+$/));
const Positive = Schema.Number.check(
  Schema.isInt(),
  Schema.isBetween({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
);
const Routes = Schema.Record(Text.check(Schema.isPattern(snowflake)), Text);
const ObjectSource = Schema.Record(Schema.String, Schema.Unknown);
const ProgramSource = Schema.Struct({
  sourceDir: Text,
  entryModule: Text,
  entry: Text,
  dependencies: Schema.optional(Schema.Record(Schema.String, Text)),
  command: Schema.optional(Schema.Array(Text)),
});
const AgentSource = Schema.Struct({
  directory: Schema.optional(Text),
  environment: Schema.optional(Schema.Record(Text, Text)),
  program: ProgramSource,
  limits: Schema.Struct({
    frameBytes: Positive.check(Schema.isLessThanOrEqualTo(2147483647)),
    depth: Positive.check(Schema.isBetween({ minimum: 2, maximum: 2147483647 })),
    admissionSeconds: Schema.Number.check(Schema.isGreaterThan(0), Schema.isFinite()),
  }),
  discord: Schema.optional(Schema.Boolean),
  images: Schema.optional(Schema.Boolean),
  options: Schema.optional(Schema.Array(Text).check(Schema.isUnique())),
  models: Schema.optional(
    Schema.Array(Text.check(Schema.isPattern(/^openrouter:[A-Za-z0-9][A-Za-z0-9._~:/-]{0,199}$/))).check(
      Schema.isUnique(),
    ),
  ),
  config: ObjectSource,
  user: Schema.optional(Schema.Struct({
    members: Schema.Array(Text.check(Schema.isPattern(snowflake))).check(Schema.isMinLength(1), Schema.isUnique()),
    config: ObjectSource,
  })),
});
const Root = Schema.Struct({
  version: Schema.Literal(1),
  concurrency: Schema.optional(Positive),
  limits: Schema.Struct({
    pending_requests: Schema.optional(Positive),
    lifetime_ms: Schema.optional(Positive),
    stop_ms: Positive,
    rpc_bytes: Schema.optional(Positive),
    output_messages: Schema.optional(Positive),
    grant_lifetime_ms: Positive.check(Schema.isLessThanOrEqualTo(2147483647)),
  }),
  agents: Schema.Record(Text.check(Schema.isPattern(/^[a-z0-9_-]{1,32}$/)), Schema.Unknown),
  policies: Schema.Struct({
    members: Schema.optional(Routes),
    channels: Schema.optional(Routes),
    guilds: Schema.optional(Routes),
  }),
});
const ParameterSource = Schema.Struct({
  name: Text.check(Schema.isPattern(/^(?!prompt$|image$)[a-z0-9_-]{1,32}$/)),
  path: Text.check(
    Schema.isPattern(/^(config|input)(\.(?!(__proto__|prototype|constructor)(\.|$))[A-Za-z_][A-Za-z0-9_-]*)+$/),
  ),
  type: Schema.Literals(["string", "integer", "number", "boolean"]),
  default: Schema.Unknown,
  description: Text.check(Schema.isMaxLength(100)),
  minimum: Schema.optional(Schema.Number.check(Schema.isFinite())),
  maximum: Schema.optional(Schema.Number.check(Schema.isFinite())),
  autocomplete: Schema.optional(Text),
  choices: Schema.optional(
    Schema.Array(Text.check(Schema.isMaxLength(100))).check(Schema.isBetweenLength(1, 25), Schema.isUnique()),
  ),
});
const DescriptionSource = Schema.Struct({
  input: Schema.Literal("json"),
  output: Schema.Literal("json"),
  durable: Schema.Literal(true),
  record: Schema.Literal(true),
  contract: Schema.Literal("inquiry-v2"),
  profile: Schema.optional(Schema.Struct({
    field: Text.check(Schema.isPattern(/^(?!__proto__$|prototype$|constructor$)[A-Za-z_][A-Za-z0-9_-]*$/)),
    inference: Schema.optional(
      Text.check(Schema.isPattern(/^(?!__proto__$|prototype$|constructor$)[A-Za-z_][A-Za-z0-9_-]*$/)),
    ),
  })),
  parameters: Schema.Array(ParameterSource),
});
const decodeRoot = Schema.decodeUnknownSync(Root, { onExcessProperty: "error" });
const decodeAgent = Schema.decodeUnknownSync(AgentSource, { onExcessProperty: "error" });
const decodeDescription = Schema.decodeUnknownSync(DescriptionSource, { onExcessProperty: "error" });
export type Deployment = ReturnType<typeof parseAgent>;
export type Agent = ReturnType<typeof configureParameters>;
export type Limits = ReturnType<typeof parseConfig>["limits"];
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
  const root = decodeRoot(parseYaml(source));
  const agents = Object.fromEntries(
    Object.entries(root.agents).map(([name, value]) => [name, parseAgent(value, directory)]),
  );
  if (!allowEmpty && !Object.keys(agents).length) throw new TypeError("at least one agent must be defined");
  const policies = { members: {}, channels: {}, guilds: {}, ...root.policies };
  for (const [field, routes] of Object.entries(policies)) {
    for (const selected of Object.values(routes)) {
      if (!Object.hasOwn(agents, selected)) throw new TypeError(`${field} references unknown agent: ${selected}`);
    }
  }
  return {
    directory,
    agents,
    policies,
    concurrency: root.concurrency ?? 4,
    limits: { pending_requests: 32, lifetime_ms: 600000, rpc_bytes: 8388608, output_messages: 32, ...root.limits },
  };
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
  const description = decodeDescription(source);
  const profile = description.profile;
  if (agent.user && profile?.inference && agent.user.config[profile.inference] !== false) {
    throw new TypeError("the user view must disable inference; self delegates through the agent view");
  }
  const names = new Set(description.parameters.map((field) => field.name));
  const paths = new Set(description.parameters.map((field) => field.path));
  if (names.size !== description.parameters.length || paths.size !== description.parameters.length) {
    throw new TypeError("duplicate parameter name or path");
  }
  for (const field of description.parameters) {
    const bounds = [field.minimum, field.maximum].filter((value) => value !== undefined);
    if (
      field.autocomplete && field.type !== "string" ||
      field.choices && (field.type !== "string" || field.autocomplete) ||
      bounds.length && !["integer", "number"].includes(field.type) ||
      field.type === "integer" && bounds.some((value) => !Number.isSafeInteger(value)) ||
      field.minimum !== undefined && field.maximum !== undefined && field.minimum > field.maximum
    ) {
      throw new TypeError(`invalid parameter constraints: ${field.name}`);
    }
  }
  for (const path of agent.options) if (!paths.has(path)) throw new TypeError(`unknown configured option: ${path}`);
  if (agent.options.length + 1 + Number(agent.images) > 25) {
    throw new TypeError("Discord permits at most 25 options per agent");
  }
  const parameters = Object.fromEntries(agent.options.map((selected) => {
    const field = description.parameters.find((field) => field.path === selected)!;
    const path = field.path.split(".") as ["config" | "input", ...string[]];
    let value: unknown = path[0] === "config" ? agent.config : undefined;
    for (const key of path.slice(1)) {
      value = value && typeof value === "object" ? (value as Record<string, unknown>)[key] : undefined;
    }
    return [field.name, {
      ...field,
      path,
      default: value ?? field.default,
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
  const values = Object.fromEntries(
    Object.values(parameters).map((field) => {
      const number = Schema.Number.check(
        Schema.isFinite(),
        ...(field.type === "integer" ? [Schema.isInt()] : []),
        ...(field.minimum === undefined ? [] : [Schema.isGreaterThanOrEqualTo(field.minimum)]),
        ...(field.maximum === undefined ? [] : [Schema.isLessThanOrEqualTo(field.maximum)]),
      );
      return [
        field.name,
        Schema.optionalKey(
          field.type === "string"
            ? field.choices ? Schema.Literals(field.choices) : Schema.String
            : field.type === "boolean"
            ? Schema.Boolean
            : number,
        ),
      ];
    }),
  );
  return {
    ...agent,
    parameters,
    profileField: profile?.field,
    decodeOptions: Schema.decodeUnknownSync(Schema.Struct(values), { onExcessProperty: "error" }),
  };
}

export function optionValues(agent: Agent, values: Readonly<Record<string, unknown>>) {
  const output: Record<"input" | "config", Record<string, unknown>> = {
    input: Object.create(null),
    config: Object.create(null),
  };
  for (const [name, value] of Object.entries(agent.decodeOptions(values))) {
    const [target, ...path] = agent.parameters[name].path;
    let object = output[target as "input" | "config"];
    if (target === "input") {
      for (const key of path.slice(0, -1)) object = (object[key] ??= Object.create(null)) as Record<string, unknown>;
    }
    object[target === "config" ? path.join(".") : path.at(-1)!] = value;
  }
  return output;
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
  override: Readonly<Record<string, unknown>> = {},
  view: "agent" | "user" = "agent",
): Record<string, unknown> {
  const selected = view === "user" ? agent.user! : agent;
  const config = expandTemplate(selected.config, variables) as Record<string, unknown>;
  for (const [name, value] of Object.entries(override)) {
    const path = name.split(".");
    let object = config;
    for (const key of path.slice(0, -1)) object = (object[key] ??= Object.create(null)) as Record<string, unknown>;
    object[path.at(-1)!] = value;
  }
  if (view === "user" && agent.profileField) {
    config[agent.profileField] = invocationConfig(agent, variables, override);
  }
  return config;
}

function parseAgent(value: unknown, directory: string) {
  const input = decodeAgent(value);
  const root = input.directory === undefined ? directory : resolve(directory, input.directory);
  const program = parseProgram(input.program, root);
  const agent = {
    ...input,
    directory: root,
    program,
    discord: input.discord ?? false,
    images: input.images ?? false,
    models: input.models ?? [],
    options: input.options ?? [],
    user: input.user ? { ...input.user, config: { ...input.config, ...input.user.config } } : undefined,
  };
  return { ...agent, deployment: JSON.stringify(agent) };
}

function parseProgram(input: Schema.Schema.Type<typeof ProgramSource>, directory: string) {
  const entry = input.entryModule;
  if (
    isAbsolute(entry) || entry.includes("\\") || entry.split("/").some((part) => !part || part === "." || part === "..")
  ) throw new TypeError("program entryModule must be a safe relative path");
  if (input.command && !input.command.length) throw new TypeError("program command must not be empty");
  return {
    sourceDir: resolve(directory, input.sourceDir),
    entryModule: entry,
    entry: input.entry,
    dependencies: Object.fromEntries(
      Object.entries(input.dependencies ?? {}).map(([name, path]) => [name, resolve(directory, path)]),
    ),
    command: input.command,
  };
}
