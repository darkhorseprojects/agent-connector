import { isAbsolute, resolve } from "@std/path";
import { parse as parseYaml, stringify as stringifyYaml } from "@std/yaml";
import { Schema } from "effect";

const snowflake = /^\d{17,20}$/;
const Text = Schema.String.check(Schema.isMinLength(1), Schema.isPattern(/^[^\0]+$/));
const Positive = Schema.Number.check(
  Schema.isInt(),
  Schema.isBetween({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
);
const Routes = Schema.Record(Schema.String, Text);
const ObjectSource = Schema.Record(Schema.String, Schema.Unknown);
const ProgramSource = Schema.Struct({
  sourceDir: Text,
  entryModule: Text,
  dependencies: Schema.optional(Schema.Record(Schema.String, Text)),
  command: Schema.optional(Schema.Array(Text)),
});
const ImportSource = Schema.Struct({
  program: Schema.Union([Schema.Literal("self"), ProgramSource]),
  config: Schema.optional(ObjectSource),
  members: Schema.Array(Text),
  imports: Schema.optional(Schema.Array(Text)),
  spawn: Schema.optional(Schema.Boolean),
});
const AgentSource = Schema.Struct({
  directory: Schema.optional(Text),
  program: ProgramSource,
  limits: Schema.Struct({
    frameBytes: Positive.check(Schema.isLessThanOrEqualTo(2147483647)),
    depth: Positive.check(Schema.isBetween({ minimum: 2, maximum: 2147483647 })),
    inFlight: Positive.check(Schema.isLessThanOrEqualTo(2147483647)),
    handles: Positive.check(Schema.isLessThanOrEqualTo(2147483647)),
    admissionSeconds: Schema.Number.check(Schema.isGreaterThan(0), Schema.isFinite()),
  }),
  spawn: Schema.optional(Schema.Array(Text)),
  discord: Schema.optional(Schema.Boolean),
  images: Schema.optional(Schema.Boolean),
  imports: Schema.optional(Schema.Record(Schema.String, ImportSource)),
  options: Schema.optional(Schema.Array(Text)),
  models: Schema.optional(Schema.Array(Text)),
  input: Schema.optional(ObjectSource),
  config: ObjectSource,
  user: Schema.optional(Schema.Struct({
    members: Schema.Array(Text.check(Schema.isPattern(snowflake))),
    config: ObjectSource,
    imports: Schema.Record(Schema.String, ImportSource),
  })),
});
const Root = Schema.Struct({
  version: Schema.Literal(1),
  concurrency: Schema.optional(Positive),
  profiling: Schema.optional(Schema.Boolean),
  limits: Schema.Struct({
    pending_requests: Schema.optional(Positive),
    lifetime_ms: Schema.optional(Positive),
    stop_ms: Positive,
    rpc_bytes: Schema.optional(Positive),
    output_messages: Schema.optional(Positive),
    grant_lifetime_ms: Positive.check(Schema.isLessThanOrEqualTo(2147483647)),
  }),
  agents: Schema.Record(Schema.String, Schema.Unknown),
  policies: Schema.Struct({
    members: Schema.optional(Routes),
    channels: Schema.optional(Routes),
    guilds: Schema.optional(Routes),
  }),
});
const ParameterSource = Schema.Struct({
  name: Text,
  path: Text,
  type: Schema.Literals(["string", "integer", "number", "boolean"]),
  description: Text,
  minimum: Schema.optional(Schema.Number),
  maximum: Schema.optional(Schema.Number),
  autocomplete: Schema.optional(Text),
  choices: Schema.optional(Schema.Array(Text)),
});
const DescriptionSource = Schema.Struct({
  input: Schema.Literal("json"),
  output: Schema.Literal("json"),
  durable: Schema.optional(Schema.Boolean),
  schema: Schema.Struct({ config: ObjectSource, input: ObjectSource }),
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
    if (!/^[a-z0-9_-]{1,32}$/.test(name)) throw new TypeError("agent name must be a Discord command name");
    agents[name] = parseAgent(name, value, directory);
  }
  if (!allowEmpty && !Object.keys(agents).length) throw new TypeError("at least one agent must be defined");
  for (const [name, agent] of Object.entries(agents)) {
    if (
      agent.user && (!agent.input || !agent.user.members.length ||
        new Set(agent.user.members).size !== agent.user.members.length)
    ) {
      throw new TypeError(`agent '${name}' user view requires JSON input and distinct authorized members`);
    }
    for (const view of [agent, ...(agent.user ? [agent.user] : [])]) {
      for (const [importName, imported] of Object.entries(view.imports)) {
        if (
          !importName || ["self", "pa", "agent", "__proto__", "prototype", "constructor"].includes(importName) ||
          importName.includes("\0")
        ) {
          throw new TypeError(`agent '${name}' import name is invalid`);
        }
        if (!imported.members.length || new Set(imported.members).size !== imported.members.length) {
          throw new TypeError(`agent '${name}' import '${importName}' needs distinct members`);
        }
        if (new Set(imported.imports).size !== imported.imports.length) {
          throw new TypeError(`agent '${name}' import '${importName}' has duplicate delegation`);
        }
        for (const delegated of imported.imports) {
          if (
            !Object.hasOwn(view.imports, delegated) && !(agent.discord && delegated === "discord") &&
            !(view === agent.user && delegated === "agent")
          ) {
            throw new TypeError(`agent '${name}' delegates an unknown Import: ${delegated}`);
          }
        }
      }
      if (agent.discord && Object.hasOwn(view.imports, "discord")) {
        throw new TypeError(`agent '${name}' declares the reserved discord import`);
      }
    }
  }
  const policies: Record<"members" | "channels" | "guilds", Record<string, string>> = {
    members: {},
    channels: {},
    guilds: {},
  };
  for (const field of ["members", "channels", "guilds"] as const) {
    for (const [id, selected] of Object.entries(root.policies[field] ?? {})) {
      if (!snowflake.test(id)) throw new TypeError(`${field} key must be a Discord snowflake`);
      if (!Object.hasOwn(agents, selected)) throw new TypeError(`${field} references unknown agent: ${selected}`);
      policies[field][id] = selected;
    }
  }
  return {
    directory,
    concurrency: root.concurrency ?? 4,
    profiling: root.profiling ?? false,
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
  agent.durable = description.durable === true;
  if (agent.user && Object.hasOwn(description.schema.config, "inference") && agent.user.config.inference !== false) {
    throw new TypeError("the user view must disable inference; self delegates through the agent view");
  }
  const grantFields = Object.entries(description.schema.config).filter(([, field]) =>
    field && typeof field === "object" && "grants" in field && field.grants === true
  );
  if (grantFields.length > 1) throw new TypeError("only one configuration field may receive Import grants");
  for (const [name, field] of grantFields) {
    if (
      ["__proto__", "prototype", "constructor"].includes(name) || (field as { type: unknown }).type !== "dictionary"
    ) {
      throw new TypeError("invalid Import grant configuration field");
    }
    agent.grantField = name;
  }
  const names = new Set<string>();
  const paths = new Set<string>();
  for (const field of description.parameters) {
    if (
      !/^[a-z0-9_-]{1,32}$/.test(field.name) || field.name === "prompt" || field.name === "image" ||
      names.has(field.name)
    ) {
      throw new TypeError(`invalid or duplicate parameter: ${field.name}`);
    }
    names.add(field.name);
    if (
      !/^(config|input)\.[A-Za-z_][A-Za-z0-9_-]*(\.[A-Za-z_][A-Za-z0-9_-]*)*$/.test(field.path) ||
      field.path.split(".").some((key) => ["__proto__", "prototype", "constructor"].includes(key)) ||
      paths.has(field.path)
    ) throw new TypeError(`invalid or duplicate parameter path: ${field.path}`);
    paths.add(field.path);
    if (field.description.length > 100 || field.autocomplete && field.type !== "string") {
      throw new TypeError(`invalid Discord parameter: ${field.name}`);
    }
    if (
      field.choices && (
        field.type !== "string" || field.autocomplete ||
        !field.choices.length || field.choices.length > 25 ||
        new Set(field.choices).size !== field.choices.length ||
        field.choices.some((value) => value.length > 100)
      )
    ) throw new TypeError(`invalid parameter choices: ${field.name}`);
    if (
      (field.minimum !== undefined || field.maximum !== undefined) &&
        field.type !== "integer" && field.type !== "number" ||
      field.type === "integer" &&
        (field.minimum !== undefined && !Number.isSafeInteger(field.minimum) ||
          field.maximum !== undefined && !Number.isSafeInteger(field.maximum)) ||
      field.minimum !== undefined && !Number.isFinite(field.minimum) ||
      field.maximum !== undefined && !Number.isFinite(field.maximum) ||
      field.minimum !== undefined && field.maximum !== undefined && field.minimum > field.maximum
    ) throw new TypeError(`invalid parameter bounds: ${field.name}`);
  }
  for (const path of agent.options) if (!paths.has(path)) throw new TypeError(`unknown configured option: ${path}`);
  agent.parameters = [...agent.options].map((path) => description.parameters.find((field) => field.path === path)!);
  for (const field of agent.parameters) {
    const [target, ...path] = field.path.split(".");
    let value: unknown = target === "config" ? agent.config : undefined;
    let schema: unknown = description.schema[target as "config" | "input"];
    for (const [index, key] of path.entries()) {
      value = value && typeof value === "object" ? (value as Record<string, unknown>)[key] : undefined;
      schema = schema && typeof schema === "object" ? (schema as Record<string, unknown>)[key] : undefined;
      if (index < path.length - 1) schema = (schema as { fields?: unknown })?.fields;
    }
    agent.defaults[field.name] = value ?? (schema as { default?: unknown })?.default ?? "automatic";
  }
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
      field.type === "integer"
        ? !Number.isSafeInteger(value)
        : field.type === "number"
        ? typeof value !== "number" || !Number.isFinite(value)
        : field.type === "boolean"
        ? typeof value !== "boolean"
        : typeof value !== "string"
    ) throw new TypeError(`option '${name}' has the wrong type`);
    if (
      typeof value === "number" &&
      (field.minimum !== undefined && value < field.minimum || field.maximum !== undefined && value > field.maximum)
    ) throw new TypeError(`option '${name}' is outside its configured limits`);
    if (field.choices && !field.choices.includes(value as string)) {
      throw new TypeError(`option '${name}' is outside its configured choices`);
    }
    const [target, ...path] = field.path.split(".");
    let object = output[target as "input" | "config"];
    for (const key of path.slice(0, -1)) object = (object[key] ??= Object.create(null)) as Record<string, unknown>;
    object[path.at(-1)!] = value;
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
  gateway?: { origin: string; token: string },
  view: "agent" | "user" = "agent",
): Uint8Array {
  const variables: Record<string, unknown> = {
    ...context,
    guild: context.guild ?? "",
    directory: agent.directory,
    "openrouter.identity": `${context.application}:${context.policy}`,
  };
  if (gateway) {
    variables["openrouter.url"] = gateway.origin;
    variables["openrouter.token"] = gateway.token;
  }
  const selected = view === "user" ? agent.user! : agent;
  const config = merge(expandTemplate(selected.config, variables), override) as Record<string, unknown>;
  if (agent.grantField) {
    config[agent.grantField] = Object.fromEntries([
      ...Object.entries(selected.imports).map(([name, grant]) => [name, grant.members]),
      ...(agent.discord ? [["discord", ["call", "document"]]] : []),
      ...(view === "user" ? [["agent", ["call"]]] : []),
    ]);
  }
  return new TextEncoder().encode(JSON.stringify(config));
}

export function invocationInput(
  agent: Agent,
  context: InvocationContext,
  prompt: string,
  images: readonly { type: string; data: string }[],
  override: Readonly<Record<string, unknown>>,
): string {
  if (!agent.input) return prompt;
  return JSON.stringify(merge(
    expandTemplate(agent.input, {
      ...context,
      guild: context.guild ?? "",
      directory: agent.directory,
      prompt,
      images,
    }),
    override,
  ));
}

function parseAgent(name: string, value: unknown, directory: string) {
  const input = decodeAgent(value);
  const root = input.directory === undefined ? directory : resolve(directory, input.directory);
  const program = parseProgram(input.program, root);
  const imports: Record<string, {
    program: "self" | ReturnType<typeof parseProgram>;
    config: Record<string, unknown>;
    members: readonly string[];
    imports: readonly string[];
    spawn: boolean;
  }> = Object.create(null);
  const userImports: typeof imports = Object.create(null);
  for (
    const [catalog, source] of [[imports, input.imports ?? {}], [userImports, {
      ...input.imports,
      ...input.user?.imports,
    }]] as const
  ) {
    for (const [importName, imported] of Object.entries(source)) {
      if (imported.program === "self" && imported.config !== undefined) {
        throw new TypeError(`agent '${name}' self Import must inherit its configuration`);
      }
      catalog[importName] = {
        program: imported.program === "self" ? "self" : parseProgram(imported.program, root),
        config: imported.config ?? {},
        members: imported.members,
        imports: imported.imports ?? [],
        spawn: imported.spawn ?? false,
      };
    }
  }
  const modelAccess = new Set(input.models ?? []);
  if (
    modelAccess.size !== (input.models ?? []).length ||
    [...modelAccess].some((id) => !/^openrouter:[A-Za-z0-9][A-Za-z0-9._~:/-]{0,199}$/.test(id))
  ) throw new TypeError(`agent '${name}' has invalid model access`);
  const options = new Set(input.options ?? []);
  if (options.size !== (input.options ?? []).length) throw new TypeError(`agent '${name}' has duplicate options`);
  if ((options.size || input.images) && !input.input) {
    throw new TypeError(`agent '${name}' options and images require a JSON input contract`);
  }
  if (input.spawn && !input.spawn.length) throw new TypeError(`agent '${name}' has an empty Spawn launcher`);
  return {
    directory: root,
    program,
    limits: input.limits,
    spawn: input.spawn,
    discord: input.discord ?? false,
    images: input.images ?? false,
    modelAccess,
    imports,
    options,
    parameters: [] as Parameter[],
    defaults: {} as Record<string, unknown>,
    grantField: undefined as string | undefined,
    durable: false,
    input: input.input,
    config: input.config,
    user: input.user
      ? {
        members: input.user.members,
        config: merge(input.config, input.user.config) as Record<string, unknown>,
        imports: userImports,
      }
      : undefined,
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
    dependencies: Object.fromEntries(
      Object.entries(input.dependencies ?? {}).map(([name, path]) => [name, resolve(directory, path)]),
    ),
    command: input.command,
  };
}

function merge(base: unknown, overlay: unknown): unknown {
  if (
    base && overlay && typeof base === "object" && typeof overlay === "object" && !Array.isArray(base) &&
    !Array.isArray(overlay)
  ) {
    const output: Record<string, unknown> = Object.assign(Object.create(null), base);
    for (const [key, value] of Object.entries(overlay)) output[key] = merge(output[key], value);
    return output;
  }
  return overlay;
}
