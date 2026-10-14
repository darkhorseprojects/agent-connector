import { spawn } from "@darkhorseprojects/portable-agents";
import { dirname, isAbsolute, join } from "@std/path";
import { Effect, Stream } from "effect";
import {
  type Agent,
  configureParameters,
  expandTemplate,
  invocationConfig,
  type InvocationContext,
  type Limits,
} from "./config.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

function packageDirectory(): string {
  const home = Deno.env.get("HOME") ?? Deno.env.get("USERPROFILE");
  if (Deno.build.os === "windows") {
    const data = Deno.env.get("LOCALAPPDATA");
    if (!data || !isAbsolute(data)) throw new Error("LOCALAPPDATA is unavailable");
    return join(data, "Agent Connector", "capabilities");
  }
  if (!home || !isAbsolute(home)) throw new Error("home directory is unavailable");
  if (Deno.build.os === "darwin") {
    return join(home, "Library", "Application Support", "Agent Connector", "capabilities");
  }
  const data = Deno.env.get("XDG_DATA_HOME");
  return join(data && isAbsolute(data) ? data : join(home, ".local", "share"), "agent-connector", "capabilities");
}

export async function materializePackages(): Promise<void> {
  for (const name of ["discord", "model", "process"]) {
    const output = join(packageDirectory(), `${name}.janet`);
    await Deno.mkdir(dirname(output), { recursive: true });
    const staged = `${output}.${crypto.randomUUID()}`;
    await Deno.writeFile(staged, await Deno.readFile(new URL(`../packages/${name}.janet`, import.meta.url)));
    await Deno.rename(staged, output);
  }
}

export function checkAgent(agent: Agent, limits: Limits) {
  return Effect.gen(function* () {
    if (agent.input) {
      const description = yield* Stream.runFold(
        spawn(
          {
            program: { ...agent.program, entry: "describe" },
            limits: agent.limits,
            cwd: agent.directory,
            environment: agent.environment,
          },
          encoder.encode(""),
          encoder.encode(JSON.stringify(Object.fromEntries(
            Object.entries(agent.config).filter(([, value]) => !JSON.stringify(value).includes("${")),
          ))),
        ),
        (): Uint8Array => new Uint8Array(),
        (output, event) => event.type === "result" ? event.output : output,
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
    if (agent.discord && !agent.capabilityField) throw new Error("agent has no provided-library configuration field");
    for (const capability of [...Object.values(agent.capabilities), ...Object.values(agent.user?.capabilities ?? {})]) {
      yield* Effect.tryPromise({
        try: () => Deno.stat(capability.module),
        catch: (error) => error instanceof Error ? error : new Error(String(error)),
      });
    }
  }).pipe(Effect.timeout(limits.lifetimeMs));
}

export function modelCatalog(
  agent: Agent,
  context: InvocationContext,
  role: string,
  service?: Service,
) {
  return Stream.runFold(
    runAgent({ agent, context, input: JSON.stringify({ role }), override: {}, service, entry: "models" }),
    (): Uint8Array => new Uint8Array(),
    (output, event) => event.type === "result" ? event.output : output,
  ).pipe(
    Effect.flatMap((output) =>
      Effect.try({
        try: () => {
          const value = JSON.parse(decoder.decode(output));
          if (
            !Array.isArray(value) ||
            value.some((model) => typeof model?.ref !== "string" || typeof model?.name !== "string")
          ) {
            throw new Error("invalid agent model catalog");
          }
          return value as { ref: string; name: string }[];
        },
        catch: (error) => error instanceof Error ? error : new Error(String(error)),
      })
    ),
  );
}

export type Service = { directory: string; scope: string; maximumBytes: number; timeoutMs: number };

export function runAgent(options: {
  agent: Agent;
  context: InvocationContext;
  input: string;
  override: Readonly<Record<string, unknown>>;
  service?: Service;
  entry?: string;
  view?: "agent" | "user";
}) {
  const { agent, service } = options;
  const config = service
    ? {
      scope: service.scope,
      maximumBytes: service.maximumBytes,
      timeoutMs: service.timeoutMs,
      command: [Deno.execPath(), "capability", service.directory],
    }
    : undefined;
  const services = {
    capabilities: agent.discord && config && options.entry !== "models"
      ? {
        discord: {
          module: join(packageDirectory(), "discord.janet"),
          config: { ...config, command: [...config.command, "discord"] },
        },
      }
      : {},
    modelTransport: agent.modelAccess.size && config
      ? {
        module: join(packageDirectory(), "model.janet"),
        config: { ...config, command: [...config.command, "model"] },
      }
      : undefined,
  };
  return spawn(
    {
      program: {
        ...agent.program,
        entry: options.entry ?? agent.program.entry,
        command: expandTemplate(agent.program.command, {
          ...options.context,
          guild: options.context.guild ?? "",
          directory: agent.directory,
        }) as string[] | undefined,
      },
      limits: agent.limits,
      cwd: agent.directory,
      environment: agent.environment,
    },
    encoder.encode(options.input),
    invocationConfig(agent, options.context, options.override, services, options.view),
  );
}
