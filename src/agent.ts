import * as NodeChildProcessSpawner from "@effect/platform-node/child-process";
import * as NodeFileSystem from "@effect/platform-node/file-system";
import * as NodePath from "@effect/platform-node/path";
import { type Agent, type Import, make as makeAgent } from "@darkhorseprojects/portable-agents";
import { dirname, isAbsolute, join } from "@std/path";
import { Effect, Layer, Stream } from "effect";
import { configureParameters, invocationConfig, type InvocationContext, type Policy } from "./config.ts";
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
  const configured = Deno.env.get("XDG_DATA_HOME");
  const data = configured && isAbsolute(configured) ? configured : join(home, ".local", "share");
  return join(data, "agent-connector", "packages", "discord");
}

export async function materializeDiscordPackage(): Promise<void> {
  const destination = discordSourceDir();
  for (const path of ["discord.md", "lunajson/decoder.lua", "lunajson/encoder.lua"]) {
    const source = await Deno.readFile(new URL(`../packages/discord/${path}`, import.meta.url));
    const output = join(destination, path);
    await Deno.mkdir(dirname(output), { recursive: true });
    let current: Uint8Array | undefined;
    try {
      current = await Deno.readFile(output);
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
    if (!current || current.length !== source.length || current.some((byte, index) => byte !== source[index])) {
      await Deno.writeFile(output, source);
    }
  }
}

function makePolicyAgent(policy: Policy) {
  return makeAgent({
    executable: "agent",
    sourceDir: policy.sourceDir,
    entryModule: policy.entryModule,
    memoryBytes: policy.memoryBytes,
    instructions: policy.instructions,
    cwd: policy.directory,
  });
}

export function checkAgent(policy: Policy) {
  return Effect.gen(function* () {
    if (policy.input) {
      const agent = yield* makePolicyAgent(policy);
      const description = yield* agent.call(encoder.encode(""), encoder.encode(JSON.stringify(policy.config)), {
        member: "describe",
      });
      yield* Effect.try({
        try: () => configureParameters(policy, JSON.parse(decoder.decode(description))),
        catch: (error) => error instanceof Error ? error : new Error(String(error)),
      });
    } else {
      yield* Effect.tryPromise({
        try: async () => {
          const output = await new Deno.Command("agent", {
            args: ["check", policy.sourceDir, policy.entryModule],
            cwd: policy.directory,
            stdin: "null",
            stdout: "null",
            stderr: "piped",
          }).output();
          if (!output.success) {
            throw new Error(decoder.decode(output.stderr).trim() || `agent check exited ${output.code}`);
          }
        },
        catch: (error) => error instanceof Error ? error : new Error(String(error)),
      });
    }
  }).pipe(Effect.provide(processLayer));
}

export function modelCatalog(
  policy: Policy,
  context: InvocationContext,
  role: string,
  gateway?: { origin: string; token: string },
) {
  return Effect.gen(function* () {
    const agent = yield* makePolicyAgent(policy);
    const output = yield* agent.call(encoder.encode(role), invocationConfig(policy, context, {}, gateway), {
      member: "models",
    });
    const value: unknown = JSON.parse(decoder.decode(output));
    if (
      !Array.isArray(value) ||
      value.some((model) => !model || typeof model.ref !== "string" || typeof model.name !== "string")
    ) {
      return yield* Effect.fail(new Error("invalid agent model catalog"));
    }
    return value as { ref: string; name: string }[];
  }).pipe(Effect.provide(processLayer));
}

export function runAgent(options: {
  policy: Policy;
  policies: Readonly<Record<string, Policy>>;
  context: InvocationContext;
  input: string;
  override: Readonly<Record<string, unknown>>;
  discord?: DiscordGrant;
  modelGateways: Readonly<Record<string, { origin: string; token: string }>>;
  profile: boolean;
  member?: string;
}) {
  return Stream.unwrap(Effect.gen(function* () {
    const root = yield* makePolicyAgent(options.policy);
    const imports: Import[] = [];
    const agents = new Map<string, Agent>();
    for (const [name, value] of Object.entries(options.policy.imports)) {
      const policy = options.policies[value.policy];
      let agent = agents.get(value.policy);
      if (!agent) {
        agent = yield* makePolicyAgent(policy);
        agents.set(value.policy, agent);
      }
      imports.push({
        name,
        agent,
        config: invocationConfig(
          policy,
          { ...options.context, policy: value.policy },
          value.config,
          options.modelGateways[value.policy],
        ),
      });
    }
    if (options.policy.discord) {
      if (!options.discord) return yield* Effect.fail(new Error("Discord grant is unavailable"));
      imports.push({
        name: "discord",
        agent: yield* makeAgent({
          executable: "agent",
          sourceDir: discordSourceDir(),
          entryModule: "discord",
        }),
        config: encoder.encode(options.discord.config),
      });
    }
    return root.stream(
      encoder.encode(options.input),
      invocationConfig(
        options.policy,
        options.context,
        options.override,
        options.modelGateways[options.context.policy],
      ),
      { imports, profile: options.profile, member: options.member },
    );
  })).pipe(Stream.provide(processLayer));
}
