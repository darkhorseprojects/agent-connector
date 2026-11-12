import { createHash } from "node:crypto";
import { extname, isAbsolute, join, relative, resolve } from "node:path";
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
const Routes = z.record(Id, Text).default({});
const ObjectSource = z.record(z.string(), z.unknown());
const AgentSource = z.strictObject({
  handle: Text.optional(),
  directory: Text.optional(),
  environment: z.record(Text, Text).optional(),
  module: Text.default("src/main.janet"),
  imports: z.array(Text.regex(/^[a-z][a-z0-9_-]{0,31}$/))
    .refine((items) => new Set(items).size === items.length).default([]),
  transport: z.strictObject({
    "frame-bytes": Positive.max(2147483647),
    "admission-seconds": z.number().positive(),
  }),
  discord: z.strictObject({
    channels: z.record(
      Id,
      z.array(z.enum([
        "list-messages",
        "get-message",
        "create-message",
        "edit-message",
        "delete-message",
        "add-reaction",
        "remove-reaction",
      ])),
    ).default({}),
    inspect: z.boolean().default(false),
    images: z.boolean().default(false),
    options: z.array(Text).refine((items) => new Set(items).size === items.length).default([]),
    execute: z.strictObject({
      members: z.array(Id).min(1).refine((items) => new Set(items).size === items.length),
      config: ObjectSource,
    }).optional(),
  }).prefault({}),
  config: ObjectSource,
});
const Root = z.strictObject({
  version: z.literal(1),
  limits: z.strictObject({
    observation_ms: z.number().int().min(0).max(2147483647).default(0),
    stop_ms: Positive,
    rpc_bytes: Positive.default(8388608),
    web_ms: Positive.max(2147483647).default(150000),
    output_messages: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(0),
    grant_lifetime_ms: z.number().int().min(0).max(2147483647).default(86400000),
  }),
  peers: z.record(
    Text.regex(/^(?!(?:discord|exa|tinyfish)$)[a-z][a-z0-9_-]{0,31}$/),
    z.strictObject({
      directory: Text,
      code: z.boolean().default(false),
      temporary: z.boolean().default(false),
    }),
  ).default({}),
  agents: z.record(Text.regex(/^(?!(?:discord|exa|tinyfish)$)[a-z0-9_-]{1,32}$/), AgentSource),
  routes: z.strictObject({ members: Routes, channels: Routes, guilds: Routes }),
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
});
const Description = z.strictObject({
  initialize: Text.optional(),
  history: Positive,
  profile: z.strictObject({ field: ProfileField, inference: ProfileField.optional() }).optional(),
  parameters: z.array(Parameter),
});
export type Deployment = ReturnType<typeof parseConfig>["agents"][string];
export type Agent = ReturnType<typeof configureParameters>;
export type Limits = z.infer<typeof Root>["limits"];
export type Overrides = Readonly<Record<string, unknown>>;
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
  parent?: string;
  messageChannel?: string;
}>;

export function parseConfig(source: string, directory: string, allowEmpty = false) {
  const root = Root.parse(parseYaml(source));
  const peers = Object.fromEntries(
    Object.entries(root.peers).map((
      [name, peer],
    ) => [name, { ...peer, directory: Deno.realPathSync(resolve(directory, peer.directory)) }]),
  );
  const agents = Object.fromEntries(
    Object.entries(root.agents).map(([name, input]) => {
      if (!input.handle) throw new TypeError(`agent ${name} needs a handle in its own ac.yaml`);
      const location = Deno.realPathSync(resolve(directory, input.directory ?? "."));
      if (extname(input.module) !== ".janet") throw new TypeError("unsupported source runtime");
      const module = Deno.realPathSync(resolve(location, input.module));
      const path = relative(location, module);
      if (isAbsolute(path) || path.split(/[\\/]/)[0] === "..") {
        throw new TypeError("module must belong to its source installation");
      }
      const agent = {
        handle: input.handle,
        name,
        instance: directory,
        directory: location,
        peers,
        imports: input.imports,
        environment: expandTemplate(input.environment, { directory: location }) as Record<string, string> | undefined,
        module,
        limits: { frameBytes: input.transport["frame-bytes"], admissionSeconds: input.transport["admission-seconds"] },
        discord: input.discord.channels,
        inspect: input.discord.inspect,
        images: input.discord.images,
        options: input.discord.options,
        config: input.config,
        user: input.discord.execute
          ? { members: input.discord.execute.members, config: { ...input.config, ...input.discord.execute.config } }
          : undefined,
      };
      return [name, {
        ...agent,
        deployment: JSON.stringify(
          createHash("sha256").update(
            JSON.stringify(
              agent,
              (_key, value: unknown) =>
                value && typeof value === "object" && !Array.isArray(value)
                  ? Object.fromEntries(
                    Object.entries(value).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0),
                  )
                  : value,
            ),
          ).digest("hex"),
        ),
      }];
    }),
  );
  const handles = new Set<string>();
  for (const agent of Object.values(agents)) {
    if (handles.has(agent.handle)) throw new TypeError(`conflicting agent handle: ${agent.handle}`);
    handles.add(agent.handle);
    for (const name of agent.imports) {
      if (!["exa", "tinyfish"].includes(name) && !agents[name] && !peers[name]) {
        throw new TypeError(`unknown import: ${name}`);
      }
      if (name === agent.name) throw new TypeError("an agent cannot import itself through Connector");
    }
  }
  if (!allowEmpty && !Object.keys(agents).length) throw new TypeError("at least one agent must be defined");
  for (const routes of Object.values(root.routes)) {
    for (const selected of Object.values(routes)) {
      if (!Object.hasOwn(agents, selected)) throw new TypeError(`unknown agent: ${selected}`);
    }
  }
  return { ...root, peers, directory, agents };
}

export async function readConfig(directory: string, initialize = false, allowEmpty = false) {
  directory = await Deno.realPath(directory);
  const path = join(directory, "ac.yaml");
  using file = await Deno.open(path, { read: true, write: initialize });
  await file.lock(initialize);
  const source = await Deno.readTextFile(path);
  if (!initialize) return parseConfig(source, directory, allowEmpty);
  const document = parseYaml(source) as Record<string, unknown>;
  const root = Root.parse(document);
  let changed = false;
  for (const [name, agent] of Object.entries(root.agents)) {
    if (agent.handle !== undefined) continue;
    (document.agents as Record<string, Record<string, unknown>>)[name].handle = crypto.randomUUID();
    changed = true;
  }
  const resolved = parseConfig(stringifyYaml(document), directory, allowEmpty);
  if (changed) {
    await Deno.writeTextFile(path, stringifyYaml(document));
    await file.sync();
  }
  return resolved;
}

export function emptyConfig(): string {
  return stringifyYaml({
    version: 1,
    limits: { grant_lifetime_ms: 86400000, stop_ms: 5000 },
    agents: {},
    routes: {},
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
  const selected = new Set<string>();
  for (const selector of agent.options) {
    const matches = [...fields.keys()].filter((path) => {
      const name = path.replaceAll(".", "/");
      return selector === "*" || name === selector ||
        selector.endsWith("/*") && name.startsWith(selector.slice(0, -1));
    });
    if (!matches.length) throw new TypeError(`unknown configured option: ${selector}`);
    for (const path of matches) selected.add(path);
  }
  if (selected.size + 1 + Number(agent.images) > 25) throw new TypeError("too many Discord options");
  const parameters = Object.fromEntries(
    [...selected].sort().map((pathName) => {
      const field = fields.get(pathName)!;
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
    }),
  );
  return {
    ...agent,
    parameters,
    initialize: description.initialize,
    history: description.history,
    profileField: profile?.field,
  };
}

export function optionValues(agent: Agent, values: Overrides): Overrides {
  return Object.fromEntries(
    Object.entries(values).map(([name, value]) => {
      const field = agent.parameters[name];
      if (!field) throw new TypeError(`unknown option: ${name}`);
      return [name, field.schema.parse(value)];
    }),
  );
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
  agent: Deployment & { profileField?: string; parameters?: Agent["parameters"] },
  variables: Readonly<Record<string, unknown>>,
  override: Overrides = {},
  view: "agent" | "user" = "agent",
  target: "input" | "config" = "config",
): Record<string, unknown> {
  const config = target === "input"
    ? Object.create(null)
    : expandTemplate((view === "user" ? agent.user! : agent).config, variables) as Record<string, unknown>;
  for (const [name, supplied] of Object.entries(override)) {
    const field = agent.parameters?.[name];
    if (!field) throw new TypeError(`unknown option: ${name}`);
    const [destination, ...path] = field.path;
    if (destination !== target) continue;
    let object = config;
    for (const key of path.slice(0, -1)) object = (object[key] ??= Object.create(null)) as Record<string, unknown>;
    object[path.at(-1)!] = supplied;
  }
  if (target === "config" && view === "user" && agent.profileField) {
    config[agent.profileField] = invocationConfig(agent, variables, override);
  }
  return config;
}
