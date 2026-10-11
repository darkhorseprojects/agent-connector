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
const LimitSource = Schema.Struct({
  pending_requests: Schema.optional(Positive),
  lifetime_ms: Schema.optional(Positive),
  rpc_bytes: Schema.optional(Positive),
  output_messages: Schema.optional(Positive),
  grant_lifetime_ms: Positive.check(Schema.isLessThanOrEqualTo(2147483647)),
});
const ImportSource = Schema.Struct({
  policy: Text,
  config: Schema.optional(ObjectSource),
  members: Schema.Array(Text),
  imports: Schema.optional(Schema.Array(Text)),
  spawn: Schema.optional(Schema.Boolean),
});
const PolicySource = Schema.Struct({
  directory: Schema.optional(Text),
  source: Text,
  entry: Text,
  limits: Schema.Struct({
    frameBytes: Positive,
    depth: Positive,
    inFlight: Positive,
    handles: Positive,
    admissionSeconds: Positive,
  }),
  command: Schema.optional(Schema.Array(Text)),
  dependencies: Schema.optional(Schema.Record(Schema.String, Text)),
  spawn: Schema.optional(Schema.Array(Text)),
  discord: Schema.optional(Schema.Boolean),
  images: Schema.optional(Schema.Boolean),
  imports: Schema.optional(Schema.Record(Schema.String, ImportSource)),
  options: Schema.optional(Schema.Array(Text)),
  models: Schema.optional(Schema.Array(Text)),
  input: Schema.optional(ObjectSource),
  config: Schema.optional(ObjectSource),
});
const Root = Schema.Struct({
  version: Schema.Literal(3),
  concurrency: Schema.optional(Positive),
  profiling: Schema.optional(Schema.Boolean),
  limits: LimitSource,
  policies: Schema.Record(Schema.String, Schema.Unknown),
  members: Schema.optional(Routes),
  channels: Schema.optional(Routes),
  guilds: Schema.optional(Routes),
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
  parameters: Schema.Array(ParameterSource),
});
const decodeRoot = Schema.decodeUnknownSync(Root, { onExcessProperty: "error" });
const decodePolicy = Schema.decodeUnknownSync(PolicySource, { onExcessProperty: "error" });
const decodeDescription = Schema.decodeUnknownSync(DescriptionSource, { onExcessProperty: "error" });
const decodeObject = Schema.decodeUnknownSync(ObjectSource);
export type Parameter = Schema.Schema.Type<typeof ParameterSource>;
export type Policy = ReturnType<typeof parsePolicy>;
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
  const policies: Record<string, Policy> = Object.create(null);
  for (const [name, value] of Object.entries(root.policies)) {
    if (!/^[a-z0-9_-]{1,32}$/.test(name)) throw new TypeError("policy name must be a Discord command name");
    policies[name] = parsePolicy(name, value, directory);
  }
  if (!allowEmpty && !Object.keys(policies).length) throw new TypeError("at least one policy must be defined");
  if (Object.keys(policies).length > 25) throw new TypeError("Discord permits at most 25 policy subcommands");
  for (const [name, policy] of Object.entries(policies)) {
    for (const [importName, imported] of Object.entries(policy.imports)) {
      if (!importName || importName === "pa" || importName.includes("\0")) {
        throw new TypeError(`policy '${name}' import name is invalid`);
      }
      if (!Object.hasOwn(policies, imported.policy)) {
        throw new TypeError(`policy '${name}' imports unknown policy: ${imported.policy}`);
      }
      if (!imported.members.length || new Set(imported.members).size !== imported.members.length) {
        throw new TypeError(`policy '${name}' import '${importName}' needs distinct members`);
      }
      for (const delegated of imported.imports) {
        if (!Object.hasOwn(policy.imports, delegated) && !(policy.discord && delegated === "discord")) {
          throw new TypeError(`policy '${name}' delegates an unknown Import: ${delegated}`);
        }
      }
    }
    if (policy.discord && Object.hasOwn(policy.imports, "discord")) {
      throw new TypeError(`policy '${name}' declares the reserved discord import`);
    }
  }
  const route = (input: Record<string, string>, field: string) =>
    Object.fromEntries(
      Object.entries(input).map(([id, selected]) => {
        if (!snowflake.test(id)) throw new TypeError(`${field} key must be a Discord snowflake`);
        if (!Object.hasOwn(policies, selected)) throw new TypeError(`${field} references unknown policy: ${selected}`);
        return [id, selected];
      }),
    );
  return {
    directory,
    concurrency: root.concurrency ?? 4,
    profiling: root.profiling ?? false,
    limits: {
      pendingRequests: root.limits?.pending_requests ?? 32,
      lifetimeMs: root.limits?.lifetime_ms ?? 600000,
      rpcBytes: root.limits?.rpc_bytes ?? 8388608,
      outputMessages: root.limits?.output_messages ?? 32,
      grantLifetimeMs: root.limits!.grant_lifetime_ms,
    },
    policies,
    members: route(root.members ?? {}, "members"),
    channels: route(root.channels ?? {}, "channels"),
    guilds: route(root.guilds ?? {}, "guilds"),
  };
}

export function emptyConfig(): string {
  return stringifyYaml({ version: 3, limits: { grant_lifetime_ms: 86400000 }, policies: {} });
}

export function configureParameters(policy: Policy, source: unknown): void {
  const description = decodeDescription(source);
  policy.durable = description.durable === true;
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
  for (const path of policy.options) if (!paths.has(path)) throw new TypeError(`unknown configured option: ${path}`);
  policy.parameters = description.parameters.filter((field) => policy.options.has(field.path));
  if (policy.parameters.length + 1 + Number(policy.images) > 25) {
    throw new TypeError("Discord permits at most 25 options per policy");
  }
}

export function optionValues(
  policy: Policy,
  values: Readonly<Record<string, unknown>>,
) {
  const output: Record<"input" | "config", Record<string, unknown>> = {
    input: Object.create(null),
    config: Object.create(null),
  };
  for (const [name, value] of Object.entries(values)) {
    const field = policy.parameters.find((field) => field.name === name);
    if (!field) throw new TypeError(`option '${name}' is not enabled`);
    if (
      field.type === "integer"
        ? !Number.isSafeInteger(value)
        : field.type === "number"
        ? typeof value !== "number" || !Number.isFinite(value)
        : field.type === "boolean"
        ? typeof value !== "boolean"
        : typeof value !== "string"
    ) {
      throw new TypeError(`option '${name}' has the wrong type`);
    }
    if (
      typeof value === "number" &&
      (field.minimum !== undefined && value < field.minimum || field.maximum !== undefined && value > field.maximum)
    ) {
      throw new TypeError(`option '${name}' is outside its configured limits`);
    }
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
  policy: Policy,
  context: InvocationContext,
  override: Readonly<Record<string, unknown>> = {},
  gateway?: { origin: string; token: string },
): Uint8Array {
  const variables: Record<string, unknown> = {
    ...context,
    guild: context.guild ?? "",
    directory: policy.directory,
    "openrouter.url": gateway?.origin,
    "openrouter.token": gateway?.token,
    "openrouter.identity": `${context.application}:${context.policy}`,
  };
  if (!gateway) {
    delete variables["openrouter.url"];
    delete variables["openrouter.token"];
  }
  const config = merge(expandTemplate(policy.config, variables), override);
  return new TextEncoder().encode(JSON.stringify(config));
}

export function invocationInput(
  policy: Policy,
  context: InvocationContext,
  prompt: string,
  images: readonly { type: string; data: string }[],
  override: Readonly<Record<string, unknown>>,
): string {
  if (!policy.input) return prompt;
  const input = merge(
    expandTemplate(policy.input, {
      ...context,
      guild: context.guild ?? "",
      directory: policy.directory,
      prompt,
      images,
    }),
    override,
  );
  return JSON.stringify(input);
}

function parsePolicy(name: string, value: unknown, directory: string) {
  const input = decodePolicy(value);
  const modelAccess = new Set(input.models ?? []);
  if (
    modelAccess.size !== (input.models ?? []).length ||
    [...modelAccess].some((id) => !/^openrouter:[A-Za-z0-9][A-Za-z0-9._~:/-]{0,199}$/.test(id))
  ) throw new TypeError(`policy '${name}' has invalid model access`);
  relativePath(input.entry, `policy '${name}' entry`);
  const source = relativePath(input.source, `policy '${name}' source`);
  const imports: Record<
    string,
    {
      policy: string;
      config: Record<string, unknown>;
      members: readonly string[];
      imports: readonly string[];
      spawn: boolean;
    }
  > = Object.create(null);
  for (const [importName, imported] of Object.entries(input.imports ?? {})) {
    imports[importName] = {
      policy: imported.policy,
      config: decodeObject(imported.config ?? {}),
      members: imported.members,
      imports: imported.imports ?? [],
      spawn: imported.spawn ?? false,
    };
  }
  const root = input.directory === undefined
    ? directory
    : isAbsolute(input.directory)
    ? input.directory
    : resolve(directory, input.directory);
  const options = new Set(input.options ?? []);
  if (options.size !== (input.options ?? []).length) throw new TypeError(`policy '${name}' has duplicate options`);
  if ((options.size || input.images) && !input.input) {
    throw new TypeError(`policy '${name}' options and images require a JSON input contract`);
  }
  return {
    directory: root,
    sourceDir: resolve(root, source),
    entryModule: input.entry,
    limits: input.limits,
    command: input.command,
    spawn: input.spawn,
    dependencies: Object.fromEntries(
      Object.entries(input.dependencies ?? {}).map(([name, path]) => [name, resolve(root, path)]),
    ),
    discord: input.discord ?? false,
    images: input.images ?? false,
    modelAccess,
    imports,
    options,
    parameters: [] as Parameter[],
    durable: false,
    input: input.input === undefined ? undefined : decodeObject(input.input),
    config: decodeObject(input.config ?? {}),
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

function relativePath(path: string, name: string): string {
  if (
    isAbsolute(path) || path.includes("\\") || path.split("/").some((part) => !part || part === "." || part === "..")
  ) throw new TypeError(`${name} must be a safe relative path`);
  return path;
}
