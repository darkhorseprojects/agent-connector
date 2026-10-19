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
  contract: Schema.Literal("inquiry-v1"),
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
export type Parameter = Schema.Schema.Type<typeof ParameterSource>;
export type Agent = ReturnType<typeof parseAgent>;
export type Limits = ReturnType<typeof parseConfig>["limits"];
export type ConnectorConfig =
  & ReturnType<typeof parseConfig>
  & Readonly<{ identity: { application: string; bot: string } }>;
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
  const agents: Record<string, Agent> = Object.create(null);
  for (const [name, value] of Object.entries(root.agents)) {
    agents[name] = parseAgent(value, directory);
  }
  if (!allowEmpty && !Object.keys(agents).length) throw new TypeError("at least one agent must be defined");
  const policies: Record<"members" | "channels" | "guilds", Record<string, string>> = {
    members: {},
    channels: {},
    guilds: {},
  };
  for (const field of ["members", "channels", "guilds"] as const) {
    for (const [id, selected] of Object.entries(root.policies[field] ?? {})) {
      if (!Object.hasOwn(agents, selected)) throw new TypeError(`${field} references unknown agent: ${selected}`);
      policies[field][id] = selected;
    }
  }
  return {
    directory,
    concurrency: root.concurrency ?? 4,
    limits: {
      pendingRequests: root.limits.pending_requests ?? 32,
      lifetimeMs: root.limits.lifetime_ms ?? 600000,
      stopMs: root.limits.stop_ms,
      rpcBytes: root.limits.rpc_bytes ?? 8388608,
      outputMessages: root.limits.output_messages ?? 32,
      grantLifetimeMs: root.limits.grant_lifetime_ms,
    },
    agents,
    policies,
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

export function configureParameters(agent: Agent, source: unknown): void {
  const description = decodeDescription(source);
  const profile = description.profile;
  if (agent.user && profile?.inference && agent.user.config[profile.inference] !== false) {
    throw new TypeError("the user view must disable inference; self delegates through the agent view");
  }
  agent.profileField = profile?.field;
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
  agent.parameters = [...agent.options].map((selected) => {
    const field = description.parameters.find((field) => field.path === selected)!;
    const [target, ...path] = field.path.split(".");
    let value: unknown = target === "config" ? agent.config : undefined;
    for (const key of path) {
      value = value && typeof value === "object" ? (value as Record<string, unknown>)[key] : undefined;
    }
    return { ...field, default: value ?? field.default };
  });
  if (agent.parameters.length + 1 + Number(agent.images) > 25) {
    throw new TypeError("Discord permits at most 25 options per agent");
  }
}

export function optionValues(agent: Agent, values: Readonly<Record<string, unknown>>) {
  const output: Record<"input" | "config", Record<string, unknown>> = {
    input: Object.create(null),
    config: Object.create(null),
  };
  for (const [name, value] of Object.entries(values)) {
    const field = agent.parameters.find((field) => field.name === name);
    if (!field) throw new TypeError(`option '${name}' is not enabled`);
    if (
      typeof value !== (field.type === "integer" ? "number" : field.type) ||
      field.type === "integer" && !Number.isSafeInteger(value) ||
      typeof value === "number" &&
        (!Number.isFinite(value) || field.minimum !== undefined && value < field.minimum ||
          field.maximum !== undefined && value > field.maximum) ||
      field.choices && !field.choices.includes(value as string)
    ) throw new TypeError(`invalid value for option '${name}'`);
    const [target, ...path] = field.path.split(".");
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
  agent: Agent,
  context: InvocationContext,
  override: Readonly<Record<string, unknown>> = {},
  services?: { discord?: Record<string, unknown>; modelTransport?: Record<string, unknown> },
  view: "agent" | "user" = "agent",
): Record<string, unknown> {
  const variables: Record<string, unknown> = {
    ...context,
    guild: context.guild ?? "",
    directory: agent.directory,
    "discord.capability": services?.discord,
    "openrouter.identity": `${context.application}:${context.policy}`,
    "openrouter.transport": services?.modelTransport,
  };
  const selected = view === "user" ? agent.user! : agent;
  const config = expandTemplate(selected.config, variables) as Record<string, unknown>;
  for (const [name, value] of Object.entries(override)) {
    const path = name.split(".");
    let object = config;
    for (const key of path.slice(0, -1)) object = (object[key] ??= Object.create(null)) as Record<string, unknown>;
    object[path.at(-1)!] = value;
  }
  if (view === "user" && agent.profileField) {
    config[agent.profileField] = invocationConfig(agent, context, override, services);
  }
  return config;
}

function parseAgent(value: unknown, directory: string) {
  const input = decodeAgent(value);
  const root = input.directory === undefined ? directory : resolve(directory, input.directory);
  const program = parseProgram(input.program, root);
  const modelAccess = new Set(input.models ?? []);
  const options = new Set(input.options ?? []);
  const agent = {
    directory: root,
    environment: input.environment,
    program,
    limits: input.limits,
    discord: input.discord ?? false,
    images: input.images ?? false,
    modelAccess,
    options,
    parameters: [] as Parameter[],
    profileField: undefined as string | undefined,
    config: input.config,
    user: input.user
      ? {
        members: input.user.members,
        config: { ...input.config, ...input.user.config },
      }
      : undefined,
  };
  return {
    ...agent,
    deployment: JSON.stringify([
      agent.directory,
      agent.environment,
      agent.program,
      agent.limits,
      agent.discord,
      agent.images,
      [...agent.modelAccess],
      [...agent.options],
      agent.config,
      agent.user,
    ]),
  };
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
