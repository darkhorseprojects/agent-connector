import { AgentError, decodeOutput, encodeRequest } from "@darkhorseprojects/portable-agents";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { type Deployment, invocationConfig, type InvocationContext, type Overrides } from "./config.ts";
import type { Store } from "./store.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });
export type Diagnostic = Pick<AgentError, "code" | "message" | "detail" | "context">;
type Observation = { type: "stderr"; text: string } | { type: "output" | "result"; value: unknown };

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

export async function materializeDiscordLibrary(directory: string): Promise<void> {
  const path = join(directory, ".agc", "libraries");
  await Deno.mkdir(path, { recursive: true, mode: 0o700 });
  const output = join(path, "discord.janet");
  const source = await Deno.readTextFile(
    new URL(`${Deno.build.standalone ? "./" : "../"}packages/discord.janet`, import.meta.url),
  );
  const staged = `${output}.${crypto.randomUUID()}`;
  await Deno.writeTextFile(staged, source);
  await Deno.rename(staged, output);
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
    "discord.capability": agent.discord && config && options.entry !== "models"
      ? {
        module: join(service!.directory, ".agc", "libraries", "discord.janet"),
        config,
      }
      : undefined,
  };
  const discovery = options.entry === "describe";
  options.signal?.throwIfAborted();
  const request = encodeRequest(
    { ...agent.program, entry: options.entry ?? agent.program.entry },
    encoder.encode(options.input),
    encoder.encode(
      JSON.stringify(
        discovery
          ? Object.fromEntries(
            Object.entries(agent.config).filter(([, value]) => !JSON.stringify(value).includes("${")),
          )
          : invocationConfig(agent, variables, options.override, options.view),
      ),
    ),
    agent.limits.frameBytes,
  );
  const child = new Deno.Command("agent", {
    args: ["run", String(agent.limits.frameBytes), String(agent.limits.admissionSeconds)],
    cwd: agent.directory,
    env: agent.environment,
    stdin: "piped",
    stdout: "piped",
    stderr: "piped",
  }).spawn();
  const failure = new AbortController();
  const signal = AbortSignal.any([failure.signal, ...(options.signal ? [options.signal] : [])]);
  const writing = ReadableStream.from([request]).pipeTo(child.stdin, { signal }).catch((error) => failure.abort(error));
  const logs = (async () => {
    let bytes = 0;
    for await (const text of child.stderr.pipeThrough(new TextDecoderStream(), { signal })) {
      bytes += encoder.encode(text).length;
      if (bytes > agent.limits.frameBytes) throw new AgentError("StderrTooLarge", "stderr exceeds frameBytes");
      if (options.observe) await options.observe({ type: "stderr", text });
      else console.error(stripVTControlCharacters(text));
    }
  })().catch((error) => {
    if (!signal.aborted) failure.abort(error);
  });
  const admission = setTimeout(
    () => failure.abort(new AgentError("AdmissionTimeout", "Execution may have accepted the request")),
    agent.limits.admissionSeconds * 1000,
  );
  const output = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  let pending = "";
  let result: Uint8Array | undefined;
  try {
    for await (const event of decodeOutput(child.stdout, agent.limits.frameBytes, signal)) {
      if (event.type === "ready") clearTimeout(admission);
      else if (event.type === "result") result = event.output;
      else {
        pending += output.decode(event.output, { stream: true });
        let newline: number;
        while ((newline = pending.indexOf("\n")) !== -1) {
          const line = pending.slice(0, newline);
          pending = pending.slice(newline + 1);
          if (encoder.encode(line).length + 1 > agent.limits.frameBytes) {
            throw new AgentError("InvalidPresentation", "Application record exceeds frameBytes");
          }
          await options.observe?.({ type: "output", value: JSON.parse(line) });
        }
        if (encoder.encode(pending).length > agent.limits.frameBytes) {
          throw new AgentError("InvalidPresentation", "Application record exceeds frameBytes");
        }
      }
    }
    const status = await child.status;
    await writing;
    signal.throwIfAborted();
    if (!status.success) throw new AgentError("ProcessFailure", `agent exited ${status.code}`);
    if (pending + output.decode()) throw new AgentError("InvalidPresentation", "Partial application record");
    if (result === undefined) throw new AgentError("InvalidProtocol", "Missing result");
    const value = JSON.parse(decoder.decode(result));
    await options.observe?.({ type: "result", value });
    return value;
  } catch (error) {
    throw signal.aborted ? signal.reason : error;
  } finally {
    clearTimeout(admission);
    failure.abort();
    child.unref();
    await Promise.all([writing, logs]);
  }
}
