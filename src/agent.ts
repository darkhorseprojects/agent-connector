import { spawn } from "@darkhorseprojects/portable-agents";
import { join } from "node:path";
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

export async function materializePackages(directory: string): Promise<void> {
  const path = join(directory, ".agc", "libraries");
  await Deno.mkdir(path, { recursive: true, mode: 0o700 });
  for (const name of ["discord", "model", "process"]) {
    const output = join(path, `${name}.janet`);
    const staged = `${output}.${crypto.randomUUID()}`;
    await Deno.writeFile(staged, await Deno.readFile(new URL(`../packages/${name}.janet`, import.meta.url)));
    await Deno.rename(staged, output);
  }
}

export async function checkAgent(agent: Agent, limits: Limits): Promise<void> {
  const description = await Effect.runPromise(
    Stream.runFold(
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
    )
      .pipe(Effect.timeout(limits.lifetimeMs)),
  );
  configureParameters(agent, JSON.parse(decoder.decode(description)));
  if (agent.discord && !agent.capabilityField) throw new Error("agent has no provided-library configuration field");
  for (const capability of [...Object.values(agent.capabilities), ...Object.values(agent.user?.capabilities ?? {})]) {
    await Deno.stat(capability.module);
  }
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
          module: join(service!.directory, ".agc", "libraries", "discord.janet"),
          config: { ...config, command: [...config.command, "discord"] },
        },
      }
      : {},
    modelTransport: agent.modelAccess.size && config
      ? {
        module: join(service!.directory, ".agc", "libraries", "model.janet"),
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
    encoder.encode(JSON.stringify(invocationConfig(agent, options.context, options.override, services, options.view))),
  );
}
