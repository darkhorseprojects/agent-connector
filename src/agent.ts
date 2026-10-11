import * as NodeChildProcessSpawner from "@effect/platform-node/child-process";
import * as NodeFileSystem from "@effect/platform-node/file-system";
import * as NodePath from "@effect/platform-node/path";
import { call, type Import, type Program, stream } from "@darkhorseprojects/portable-agents";
import { dirname, isAbsolute, join } from "@std/path";
import { Effect, Layer, Stream } from "effect";
import {
  configureParameters,
  expandTemplate,
  invocationConfig,
  type InvocationContext,
  type Policy,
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

export function checkAgent(policy: Policy) {
  return Effect.gen(function* () {
    if (policy.input) {
      const description = yield* call(
        {
          program: {
            sourceDir: policy.sourceDir,
            entryModule: policy.entryModule,
            dependencies: policy.dependencies,
            command: policy.command,
          },
          limits: policy.limits,
          cwd: policy.directory,
          member: "describe",
        },
        encoder.encode(""),
        encoder.encode(JSON.stringify(policy.config)),
      );
      yield* Effect.try({
        try: () => configureParameters(policy, JSON.parse(decoder.decode(description))),
        catch: (error) => error instanceof Error ? error : new Error(String(error)),
      });
    } else {
      yield* Effect.tryPromise({
        try: () => Deno.stat(join(policy.sourceDir, policy.entryModule)),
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
    const output = yield* call(
      {
        program: {
          sourceDir: policy.sourceDir,
          entryModule: policy.entryModule,
          dependencies: policy.dependencies,
          command: expandTemplate(policy.command, { ...context, directory: policy.directory }) as Policy["command"],
        },
        limits: policy.limits,
        cwd: policy.directory,
        member: "models",
      },
      encoder.encode(JSON.stringify({ role })),
      invocationConfig(policy, context, {}, gateway),
    );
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
  const policy = options.policy;
  const imports: Import[] = Object.entries(policy.imports).map(([name, grant]) => {
    const target = options.policies[grant.policy];
    return {
      name,
      program: {
        sourceDir: target.sourceDir,
        entryModule: target.entryModule,
        dependencies: target.dependencies,
        command: expandTemplate(target.command, {
          ...options.context,
          policy: grant.policy,
          directory: target.directory,
        }) as Policy["command"],
      } satisfies Program,
      config: invocationConfig(
        target,
        { ...options.context, policy: grant.policy },
        grant.config,
        options.modelGateways[grant.policy],
      ),
      members: grant.members,
      imports: grant.imports,
      spawn: grant.spawn,
    };
  });
  if (policy.discord) {
    if (!options.discord) return Stream.fail(new Error("Discord grant is unavailable"));
    imports.push({
      name: "discord",
      program: { sourceDir: discordSourceDir(), entryModule: "discord", dependencies: policy.dependencies },
      config: encoder.encode(options.discord.config),
      members: ["call", "document"],
    });
  }
  return stream(
    {
      program: {
        sourceDir: policy.sourceDir,
        entryModule: policy.entryModule,
        dependencies: policy.dependencies,
        command: expandTemplate(policy.command, {
          ...options.context,
          directory: policy.directory,
        }) as Policy["command"],
      },
      limits: policy.limits,
      cwd: policy.directory,
      member: options.member,
      spawn: policy.spawn,
    },
    encoder.encode(options.input),
    invocationConfig(policy, options.context, options.override, options.modelGateways[options.context.policy]),
    imports,
  ).pipe(Stream.provide(processLayer));
}
