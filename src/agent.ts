import { AgentError, type Diagnostic, type Event, spawn } from "@darkhorseprojects/portable-agents";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { type Deployment, expandTemplate, invocationConfig, type InvocationContext, type Overrides } from "./config.ts";
import type { Store } from "./store.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });
type Observation = Extract<Event, { type: "diagnostic" }> | { type: "emit" | "result"; value: unknown };

export function diagnostic(error: unknown): Diagnostic {
  return {
    code: error instanceof Error ? "code" in error ? String(error.code) : error.name : "UnknownFailure",
    message: error instanceof Error ? error.message : String(error),
    detail: error instanceof Error
      ? [error instanceof AgentError && error.detail, error.stack].filter(Boolean).join("\n")
      : undefined,
    context: error instanceof AgentError
      ? error.context
      : error instanceof Error && error.cause !== undefined
      ? { cause: error.cause instanceof Error ? diagnostic(error.cause) : error.cause }
      : undefined,
  };
}

export function formatDiagnostic(value: Diagnostic, request?: string, stage?: string): string {
  return stripVTControlCharacters(
    [
      `${request ? `[${request}] ` : ""}${value.code}${stage ? ` · ${stage}` : ""}: ${value.message}`,
      Deno.args.includes("--debug") && value.detail,
      Deno.args.includes("--debug") && value.context && JSON.stringify(value.context, null, 2),
    ].filter(Boolean).join("\n"),
  );
}

export async function materializePackages(directory: string): Promise<void> {
  const path = join(directory, ".agc", "libraries");
  await Deno.mkdir(path, { recursive: true, mode: 0o700 });
  for (const name of ["discord", "model", "process"]) {
    const output = join(path, `${name}.janet`);
    const source = await Deno.readTextFile(
      new URL(`${Deno.build.standalone ? "./" : "../"}packages/${name}.janet`, import.meta.url),
    );
    try {
      if (source === await Deno.readTextFile(output)) continue;
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
    const staged = `${output}.${crypto.randomUUID()}`;
    await Deno.writeTextFile(staged, source);
    await Deno.rename(staged, output);
  }
}

export async function runAgent(options: {
  agent: Deployment;
  context?: InvocationContext;
  input: string;
  override?: Overrides;
  service?: ReturnType<Store["grant"]>;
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
  const variables = {
    ...context,
    guild: context?.guild ?? "",
    directory: agent.directory,
    "openrouter.identity": `${context?.application}:${context?.policy}`,
    "discord.capability": agent.discord && config && options.entry !== "models"
      ? {
        module: join(service!.directory, ".agc", "libraries", "discord.janet"),
        config: { ...config, command: [...config.command, "discord"] },
      }
      : undefined,
    "openrouter.transport": agent.models.length && config
      ? {
        module: join(service!.directory, ".agc", "libraries", "model.janet"),
        config: { ...config, command: [...config.command, "model"] },
      }
      : undefined,
  };
  const discovery = options.entry === "describe";
  for await (
    const event of spawn(
      {
        program: {
          ...agent.program,
          entry: options.entry ?? agent.program.entry,
          command: discovery
            ? agent.program.command
            : expandTemplate(agent.program.command, variables) as string[] | undefined,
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
          : invocationConfig(agent, variables, options.override, options.view),
      )),
    )
  ) {
    if (event.type === "emit" || event.type === "result") {
      const value = JSON.parse(decoder.decode(event.output));
      await options.observe?.({ type: event.type, value });
      if (event.type === "result") return value;
    } else if (options.observe) await options.observe(event);
    else if (event.level !== "debug" || Deno.args.includes("--debug")) console.error(formatDiagnostic(event));
  }
}
