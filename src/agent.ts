import {
  AgentError,
  decodeOutput,
  encodeRequest,
  type ForeignImport,
  LineDecoder,
} from "@darkhorseprojects/portable-agents";
import { addAbortListener } from "node:events";
import { stripVTControlCharacters } from "node:util";
import { z } from "zod";
import {
  type Deployment,
  invocationConfig,
  type InvocationContext,
  libraryDirectory,
  type Overrides,
} from "./config.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });
export type Diagnostic = Pick<AgentError, "code" | "message" | "detail" | "context">;
type Observation = { type: "stderr"; text: string } | { type: "output"; value: unknown };
export const temporaryWorkers = new Map<string, Deno.ChildProcess>();
export const DiagnosticSchema = z.object({
  code: z.string(),
  message: z.string(),
  detail: z.string().optional(),
  context: z.record(z.string(), z.unknown()).optional(),
});
export const Outcome = z.strictObject({
  run: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  branch: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  state: z.enum(["done", "failed", "cancelled", "uncertain"]),
  value: z.unknown(),
  error: DiagnosticSchema.optional(),
});

export function diagnostic(error: unknown): Diagnostic {
  return {
    code: error instanceof DOMException
      ? error.name
      : error instanceof Error
      ? "code" in error ? String(error.code) : error.name
      : "UnknownFailure",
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

export async function runAgent(options: {
  agent: Deployment & { profileField?: string };
  context?: InvocationContext;
  input?: unknown;
  override?: Overrides;
  request?: string;
  expires?: number | null;
  credentialDirectory?: string;
  entry?: string;
  view?: "agent" | "user";
  signal?: AbortSignal;
  observe?: (event: Observation) => Promise<void>;
}): Promise<unknown> {
  const { agent, context } = options;
  const variables = {
    ...context,
    guild: context?.guild ?? "",
    directory: agent.directory,
  };
  const discovery = options.entry === "describe";
  const config = discovery
    ? Object.fromEntries(Object.entries(agent.config).filter(([, value]) => !JSON.stringify(value).includes("${")))
    : invocationConfig(agent, variables, options.override, options.view);
  for (
    const profile of [
      config,
      ...(agent.profileField && config[agent.profileField]
        ? [config[agent.profileField] as Record<string, unknown>]
        : []),
    ]
  ) {
    profile.identity = agent.instance;
    if (context?.caller) profile.caller = context.caller;
  }
  const imports: Record<string, ForeignImport> = {};
  for (
    const target of [
      ...(agent.discord ? ["discord"] : []),
      ...Object.keys(agent.peers),
      ...agent.imports.map((name) => `connector/${name}`),
    ]
  ) {
    imports[target === "discord" ? "connector/discord" : target] = {
      command: [
        Deno.execPath(),
        "import",
        agent.instance,
        options.request ?? "",
        target,
        options.credentialDirectory ?? agent.instance,
      ],
      timeoutSeconds: options.expires == null ? 0 : Math.max(0.001, (options.expires - Date.now()) / 1000),
      exports: target === "discord"
        ? { invoke: "Connector Discord operations; use the discord module." }
        : target === "connector/exa" || target === "connector/tinyfish"
        ? {
          search: "Connector-authorized web search; use the packaged Janet module.",
          fetch: "Connector-authorized page retrieval; use the packaged Janet module.",
        }
        : { self: `(${target} request) invokes the peer's self entry with :text or explicitly permitted :code.` },
    };
  }
  if (options.request && Object.keys(imports).length && !Deno.build.standalone) {
    throw new Error("Connector imports require the compiled agc executable");
  }
  options.signal?.throwIfAborted();
  const request = encodeRequest(
    {
      ...agent.program,
      dependencies: {
        ...agent.program.dependencies,
        ...(agent.discord || agent.imports.length ? { connector: libraryDirectory } : {}),
      },
      imports,
      entry: options.entry ?? agent.program.entry,
    },
    encoder.encode(options.input === undefined ? "" : JSON.stringify(options.input)),
    encoder.encode(JSON.stringify(config)),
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
  if (
    options.request && options.input && typeof options.input === "object" &&
    "persist" in options.input && options.input.persist === false
  ) {
    const id = options.request;
    temporaryWorkers.set(id, child);
    void (async () => {
      await child.status;
      if (temporaryWorkers.get(id) === child) temporaryWorkers.delete(id);
    })();
  }
  const failure = new AbortController();
  const signal = AbortSignal.any([failure.signal, ...(options.signal ? [options.signal] : [])]);
  const writing = ReadableStream.from([request]).pipeTo(child.stdin, { signal }).catch((error) => failure.abort(error));
  const logs = (async () => {
    for await (const text of child.stderr.pipeThrough(new TextDecoderStream(), { signal })) {
      if (options.observe) await options.observe({ type: "stderr", text });
      else if (Deno.args.includes("--debug")) console.error(stripVTControlCharacters(text));
    }
  })().catch((error) => {
    if (!signal.aborted) failure.abort(error);
  });
  const admission = setTimeout(
    () => failure.abort(new AgentError("AdmissionTimeout", "Execution may have accepted the request")),
    agent.limits.admissionSeconds * 1000,
  );
  const output = new LineDecoder(agent.limits.frameBytes);
  let result: unknown;
  try {
    for await (const event of decodeOutput(child.stdout, agent.limits.frameBytes, signal)) {
      if (event.type === "ready") clearTimeout(admission);
      else if (event.type === "result") result = JSON.parse(decoder.decode(event.output));
      else {
        for (const line of output.push(event.output)) {
          await options.observe?.({ type: "output", value: JSON.parse(line) });
        }
      }
    }
    const stopped = Promise.withResolvers<never>();
    using _cancellation = addAbortListener(signal, () => stopped.reject(signal.reason));
    const status = await Promise.race([child.status, stopped.promise]);
    await writing;
    signal.throwIfAborted();
    if (!status.success) throw new AgentError("ProcessFailure", `agent exited ${status.code}`);
    output.finish();
    return result;
  } catch (error) {
    throw signal.aborted ? signal.reason : error;
  } finally {
    clearTimeout(admission);
    failure.abort();
    child.unref();
    await Promise.all([writing, logs]);
  }
}
