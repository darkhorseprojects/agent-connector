import * as NodeChildProcessSpawner from "@effect/platform-node/child-process";
import * as NodeFileSystem from "@effect/platform-node/file-system";
import * as NodePath from "@effect/platform-node/path";
import { call, type Import, type Program, stream } from "@darkhorseprojects/portable-agents";
import { dirname, isAbsolute, join } from "@std/path";
import { Effect, Layer, Stream } from "effect";
import {
  type Agent,
  configureParameters,
  expandTemplate,
  invocationConfig,
  type InvocationContext,
  type Limits,
} from "./config.ts";
import type { DiscordGrant } from "./discord/rpc.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });
const processLayer = Layer.provideMerge(
  NodeChildProcessSpawner.layer,
  Layer.merge(NodeFileSystem.layer, NodePath.layer),
);

function discordSourceDir(): string {
  const home = Deno.env.get("HOME") ?? Deno.env.get("USERPROFILE");
  if (Deno.build.os === "windows") {
    const data = Deno.env.get("LOCALAPPDATA");
    if (!data || !isAbsolute(data)) throw new Error("LOCALAPPDATA is unavailable");
    return join(data, "Agent Connector", "packages", "discord");
  }
  if (!home || !isAbsolute(home)) throw new Error("home directory is unavailable");
  if (Deno.build.os === "darwin") {
    return join(home, "Library", "Application Support", "Agent Connector", "packages", "discord");
  }
  const data = Deno.env.get("XDG_DATA_HOME");
  return join(
    data && isAbsolute(data) ? data : join(home, ".local", "share"),
    "agent-connector",
    "packages",
    "discord",
  );
}

export async function materializeDiscordPackage(): Promise<void> {
  const output = join(discordSourceDir(), "discord.md");
  await Deno.mkdir(dirname(output), { recursive: true });
  await Deno.writeFile(output, await Deno.readFile(new URL("../packages/discord/discord.md", import.meta.url)));
}

export function checkAgent(agent: Agent, limits: Limits) {
  return Effect.gen(function* () {
    if (agent.input) {
      const description = yield* call(
        {
          program: agent.program,
          limits: agent.limits,
          cwd: agent.directory,
          member: "describe",
          forceKillAfter: limits.stopMs,
        },
        encoder.encode(""),
        encoder.encode(JSON.stringify(agent.config)),
      );
      yield* Effect.try({
        try: () => configureParameters(agent, JSON.parse(decoder.decode(description))),
        catch: (error) => error instanceof Error ? error : new Error(String(error)),
      });
    } else {
      yield* Effect.tryPromise({
        try: () => Deno.stat(join(agent.program.sourceDir, agent.program.entryModule)),
        catch: (error) => error instanceof Error ? error : new Error(String(error)),
      });
    }
    for (const grant of Object.values(agent.imports)) {
      if (grant.program === "self") continue;
      const program = grant.program;
      yield* Effect.tryPromise({
        try: () => Deno.stat(join(program.sourceDir, program.entryModule)),
        catch: (error) => error instanceof Error ? error : new Error(String(error)),
      });
    }
  }).pipe(Effect.timeout(limits.lifetimeMs), Effect.provide(processLayer));
}

export function modelCatalog(
  agent: Agent,
  context: InvocationContext,
  role: string,
  stopMs: number,
  gateway?: { origin: string; token: string },
) {
  return Effect.gen(function* () {
    const catalog = {
      ...agent,
      discord: false,
      spawn: undefined,
      imports: Object.fromEntries(
        Object.entries(agent.imports).map(([name, grant]) => [name, {
          ...grant,
          spawn: false,
          imports: grant.imports.filter((delegated) => delegated !== "discord"),
        }]),
      ),
    };
    const output = yield* Stream.runFold(
      runAgent({
        agent: catalog,
        context,
        input: JSON.stringify({ role }),
        override: {},
        modelGateway: gateway,
        member: "models",
        stopMs,
      }),
      (): Uint8Array => new Uint8Array(),
      (output, event) => event.type === "result" ? event.output : output,
    );
    const value: unknown = JSON.parse(decoder.decode(output));
    if (
      !Array.isArray(value) ||
      value.some((model) => !model || typeof model.ref !== "string" || typeof model.name !== "string")
    ) return yield* Effect.fail(new Error("invalid agent model catalog"));
    return value as { ref: string; name: string }[];
  });
}

export function runAgent(options: {
  agent: Agent;
  context: InvocationContext;
  input: string;
  override: Readonly<Record<string, unknown>>;
  discord?: DiscordGrant;
  modelGateway?: { origin: string; token: string };
  member?: string;
  stopMs: number;
}) {
  const agent = options.agent;
  const config = invocationConfig(agent, options.context, options.override, options.modelGateway);
  const variables = { ...options.context, guild: options.context.guild ?? "", directory: agent.directory };
  const imports: Import[] = Object.entries(agent.imports).map(([name, grant]) => {
    const program = grant.program === "self" ? agent.program : grant.program;
    return {
      name,
      program: { ...program, command: expandTemplate(program.command, variables) as Program["command"] },
      config: grant.program === "self"
        ? config
        : encoder.encode(JSON.stringify(expandTemplate(grant.config, variables))),
      members: grant.members,
      imports: grant.imports,
      spawn: grant.spawn,
    };
  });
  if (agent.discord) {
    if (!options.discord) return Stream.fail(new Error("Discord grant is unavailable"));
    imports.push({
      name: "discord",
      program: { sourceDir: discordSourceDir(), entryModule: "discord", dependencies: agent.program.dependencies },
      config: encoder.encode(options.discord.config),
      members: ["call", "document"],
    });
  }
  return stream(
    {
      program: { ...agent.program, command: expandTemplate(agent.program.command, variables) as Program["command"] },
      limits: agent.limits,
      cwd: agent.directory,
      member: options.member,
      spawn: agent.spawn,
      forceKillAfter: options.stopMs,
    },
    encoder.encode(options.input),
    config,
    imports,
  ).pipe(Stream.provide(processLayer));
}
