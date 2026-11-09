import { decode, encode, type Message } from "@darkhorseprojects/portable-agents";
import { stripVTControlCharacters } from "node:util";
import { addAbortListener } from "node:events";
import { z } from "zod";
import {
  type Deployment,
  invocationConfig,
  type InvocationContext,
  libraryDirectory,
  type Overrides,
} from "./config.ts";

export type Diagnostic = Extract<Message, { type: "error" }>["error"];
type Observation = { type: "stderr"; text: string } | { type: "output"; value: unknown };
export const DiagnosticSchema = z.object({
  code: z.string(),
  message: z.string(),
  detail: z.string().optional(),
  context: z.record(z.string(), z.unknown()).optional(),
});
export const Admission = z.strictObject({
  type: z.literal("admission"),
  script: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  store: z.string().min(1),
  request: z.string().min(1),
  persist: z.boolean(),
});
export const Outcome = z.discriminatedUnion("state", [
  z.object({
    script: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    store: z.string().min(1),
    state: z.literal("done"),
    value: z.unknown(),
    error: DiagnosticSchema.optional(),
  }),
  z.object({
    script: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    store: z.string().min(1),
    state: z.enum(["failed", "cancelled"]),
    value: z.unknown().optional(),
    error: DiagnosticSchema.optional(),
  }),
]);

export class AgentError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly detail?: string,
    readonly context?: Readonly<Record<string, unknown>>,
  ) {
    super(message);
  }
}

export function diagnostic(error: unknown): Diagnostic {
  return {
    code: error instanceof Error ? "code" in error ? String(error.code) : error.name : "UnknownFailure",
    message: error instanceof Error ? error.message : String(error),
    detail: error instanceof Error
      ? error instanceof AgentError ? error.detail ?? error.stack : error.stack
      : undefined,
    context: error instanceof Error && error.cause !== undefined
      ? { ...(error instanceof AgentError ? error.context : {}), cause: diagnostic(error.cause) }
      : error instanceof AgentError
      ? error.context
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

export function runAgent(options: {
  agent: Deployment & { profileField?: string };
  context?: InvocationContext;
  input?: unknown;
  override?: Overrides;
  expires?: number | null;
  capability?: { url: string; token: string; [Symbol.dispose](): void };
  entry?: string;
  after?: number;
  store?: string;
  view?: "agent" | "user";
  signal?: AbortSignal;
  observe?: (event: Observation) => void;
}) {
  const { agent, context, input } = options;
  let child: Deno.ChildProcess;
  let request: Uint8Array;
  try {
    const variables = { ...context, guild: context?.guild ?? "", directory: agent.directory };
    const config = options.entry === "describe"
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
      const janet = profile.janet as { imports?: Record<string, { module: string }> } | undefined;
      for (const item of Object.values(janet?.imports ?? {})) {
        if (item.module.startsWith("@connector/")) {
          item.module = `${libraryDirectory}/${item.module.slice("@connector/".length)}.janet`;
        }
      }
    }
    const imports: Record<string, unknown> = {};
    for (
      const target of [
        ...(agent.discord ? ["discord"] : []),
        ...Object.keys(agent.peers),
        ...agent.imports.map((name) => `connector/${name}`),
      ]
    ) {
      imports[target === "discord" ? "connector/discord" : target] = {
        target,
        exports: target === "discord"
          ? {
            invoke: "Connector-authorized Discord operations.",
            receipt: "Read a committed Discord delivery receipt.",
          }
          : target === "connector/exa" || target === "connector/tinyfish"
          ? { search: "Connector-authorized search.", fetch: "Connector-authorized retrieval." }
          : {
            self: "Execute independent peer work and return its committed root outcome.",
            status: "Inspect peer work by its original operation identity.",
          },
      };
    }
    options.signal?.throwIfAborted();
    request = encode({
      version: 1,
      type: "call",
      method: options.entry ?? "self",
      params: {
        input: options.expires != null && (options.entry ?? "self") === "self" && input &&
            typeof input === "object" && ["text", "code"].some((key) => key in input)
          ? { ...input, deadline: options.expires / 1000 }
          : input ?? {},
        config,
        imports,
        after: options.after,
        store: options.store,
      },
    }, agent.limits.frameBytes);
    child = new Deno.Command("janet", {
      args: [agent.module],
      cwd: agent.directory,
      env: {
        ...agent.environment,
        PA_FRAME_BYTES: String(agent.limits.frameBytes),
        AGC_CAPABILITY_URL: options.capability?.url ?? "",
        AGC_CAPABILITY_TOKEN: options.capability?.token ?? "",
      },
      stdin: "piped",
      stdout: "piped",
      stderr: "piped",
    }).spawn();
  } catch (error) {
    options.capability?.[Symbol.dispose]();
    throw error;
  }
  const status = child.status;
  void status.finally(() => options.capability?.[Symbol.dispose]());
  return {
    process: child,
    result: (async (): Promise<unknown> => {
      const failure = new AbortController();
      const signal = AbortSignal.any([failure.signal, ...(options.signal ? [options.signal] : [])]);
      const writing = ReadableStream.from([request]).pipeTo(child.stdin, { signal }).catch((error) =>
        failure.abort(error)
      );
      let stderr = "";
      const logs = (async () => {
        for await (const text of child.stderr.pipeThrough(new TextDecoderStream(), { signal })) {
          stderr = (stderr + stripVTControlCharacters(text)).slice(-agent.limits.frameBytes);
          if (options.observe) options.observe({ type: "stderr", text });
          else if (Deno.args.includes("--debug")) console.error(stripVTControlCharacters(text));
        }
      })().catch((error) => {
        if (!signal.aborted) failure.abort(error);
      });
      const admission = setTimeout(
        () =>
          failure.abort(new AgentError("AdmissionTimeout", "Source readiness timed out; admission may have occurred")),
        agent.limits.admissionSeconds * 1000,
      );
      let result: unknown;
      let caught: unknown;
      let eof = false;
      try {
        let failed = false;
        try {
          for await (
            const message of decode(
              child.stdout.pipeThrough(
                new TransformStream<Uint8Array, Uint8Array>({
                  flush() {
                    eof = true;
                  },
                }),
                { signal },
              ),
              agent.limits.frameBytes,
            )
          ) {
            switch (message.type) {
              case "ready":
                clearTimeout(admission);
                break;
              case "event":
                options.observe?.({ type: "output", value: message.value });
                break;
              case "result":
                result = message.value;
                break;
              case "error":
                throw new AgentError(
                  message.error.code,
                  message.error.message,
                  message.error.detail,
                  message.error.context,
                );
              default:
                throw new Error("Source replied with a call");
            }
          }
        } catch (error) {
          failed = true;
          caught = error;
        }
        if (!failed || eof && !(caught instanceof AgentError)) {
          signal.throwIfAborted();
          const stopped = Promise.withResolvers<never>();
          using _cancellation = addAbortListener(signal, () => stopped.reject(signal.reason));
          const exit = await Promise.race([status, stopped.promise]);
          await Promise.all([writing, logs]);
          signal.throwIfAborted();
          if (!exit.success) {
            throw new AgentError("ProcessFailure", `Janet exited ${exit.code}`, undefined, {
              exit: exit.code,
              signal: exit.signal,
              ...(failed ? { cause: diagnostic(caught) } : {}),
            });
          }
        }
        signal.throwIfAborted();
        if (failed) throw caught;
        return result;
      } catch (error) {
        caught = signal.aborted ? signal.reason : error;
      } finally {
        clearTimeout(admission);
        failure.abort();
        child.unref();
        await Promise.all([writing, logs]);
      }
      if (caught instanceof AgentError) throw caught;
      const value = diagnostic(caught);
      throw new AgentError(
        value.code,
        value.message,
        [value.detail, stderr.trim()].filter(Boolean).join("\n"),
        value.context,
      );
    })(),
  };
}
