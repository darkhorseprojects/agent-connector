import { type Event, spawn } from "@darkhorseprojects/portable-agents";
import { join } from "node:path";
import {
  configureParameters,
  type Deployment,
  expandTemplate,
  invocationConfig,
  type InvocationContext,
  type Limits,
} from "./config.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });
type Observation = Extract<Event, { type: "log" | "traceback" }> | { type: "emit"; value: unknown };

export async function materializePackages(directory: string): Promise<void> {
  const path = join(directory, ".agc", "libraries");
  await Deno.mkdir(path, { recursive: true, mode: 0o700 });
  for (const name of ["discord", "model", "process"]) {
    const output = join(path, `${name}.janet`);
    const source = await Deno.readFile(new URL(`../packages/${name}.janet`, import.meta.url));
    try {
      const current = await Deno.readFile(output);
      if (source.length === current.length && source.every((byte, index) => byte === current[index])) continue;
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
    const staged = `${output}.${crypto.randomUUID()}`;
    await Deno.writeFile(staged, source);
    await Deno.rename(staged, output);
  }
}

export async function checkAgent(agent: Deployment, limits: Limits) {
  return configureParameters(
    agent,
    await runAgent({
      agent,
      entry: "describe",
      input: "",
      signal: AbortSignal.timeout(limits.lifetime_ms),
    }),
  );
}

export type Service = { directory: string; scope: string; maximumBytes: number; timeoutMs: number };

export async function runAgent(options: {
  agent: Deployment;
  context?: InvocationContext;
  input: string;
  override?: Readonly<Record<string, unknown>>;
  service?: Service;
  entry?: string;
  view?: "agent" | "user";
  signal?: AbortSignal;
  observe?: (event: Observation) => Promise<void>;
}): Promise<unknown> {
  const { agent, service, context } = options;
  const config = service && {
    scope: service.scope,
    maximumBytes: service.maximumBytes,
    timeoutMs: service.timeoutMs,
    command: [Deno.execPath(), "capability", service.directory],
  };
  const services = {
    discord: agent.discord && config && options.entry !== "models"
      ? {
        module: join(service!.directory, ".agc", "libraries", "discord.janet"),
        config: { ...config, command: [...config.command, "discord"] },
      }
      : undefined,
    modelTransport: agent.models.length && config
      ? {
        module: join(service!.directory, ".agc", "libraries", "model.janet"),
        config: { ...config, command: [...config.command, "model"] },
      }
      : undefined,
  };
  const discovery = options.entry === "describe";
  let result: unknown;
  for await (
    const event of spawn(
      {
        program: {
          ...agent.program,
          entry: options.entry ?? agent.program.entry,
          command: discovery ? agent.program.command : expandTemplate(agent.program.command, {
            ...context!,
            guild: context!.guild ?? "",
            directory: agent.directory,
          }) as string[] | undefined,
        },
        limits: agent.limits,
        cwd: agent.directory,
        environment: agent.environment,
        signal: options.signal,
      },
      encoder.encode(options.input),
      encoder.encode(JSON.stringify(
        discovery
          ? Object.fromEntries(
            Object.entries(agent.config).filter(([, value]) => !JSON.stringify(value).includes("${")),
          )
          : invocationConfig(agent, context!, options.override ?? {}, services, options.view),
      )),
    )
  ) {
    if (event.type === "result") result = JSON.parse(decoder.decode(event.output));
    else if (event.type === "emit") {
      await options.observe?.({ type: "emit", value: JSON.parse(decoder.decode(event.output)) });
    } else await options.observe?.(event);
  }
  return result;
}
