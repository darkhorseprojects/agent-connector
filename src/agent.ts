import { decode, encode, type Message } from "@darkhorseprojects/portable-agents";
import { stripVTControlCharacters } from "node:util";
import { addAbortListener } from "node:events";
import { z } from "zod";
import type { Deployment } from "./config.ts";

export type Diagnostic = Extract<Message, { type: "error" }>["error"];
export const DiagnosticSchema = z.object({
  code: z.string(),
  message: z.string(),
  detail: z.string().optional(),
  context: z.record(z.string(), z.unknown()).optional(),
});
export const Handle = z.object({
  script: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  store: z.string().min(1),
  request: z.string().min(1),
  persist: z.boolean(),
});
export type WorkHandle = z.infer<typeof Handle>;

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

export type LiveAgent = ReturnType<typeof openAgent>;

export function openAgent(
  agent: Deployment,
  observe: (value: unknown) => void,
  invoke: (call: Extract<Message, { type: "call" }>, signal: AbortSignal) => Promise<unknown>,
) {
  const connection = new AbortController();
  const incoming = new Set<string>();
  const child = new Deno.Command("janet", {
    args: [agent.module],
    cwd: agent.directory,
    env: {
      ...agent.environment,
      PA_FRAME_BYTES: String(agent.limits.frameBytes),
      PA_HANDLE: agent.handle,
    },
    stdin: "piped",
    stdout: "piped",
    stderr: "piped",
  }).spawn();
  const writer = child.stdin.getWriter();
  const ready = Promise.withResolvers<void>();
  const pending = new Map<string, PromiseWithResolvers<unknown>>();
  const status = child.status;
  let sequence = 0;
  let loaded = false;
  let closing = false;
  let failure: unknown;
  let stderr = "";
  const timeout = setTimeout(() => {
    failure = new AgentError("AdmissionTimeout", "Agent readiness timed out");
    child.kill("SIGKILL");
  }, agent.limits.admissionSeconds * 1000);
  const logs = (async () => {
    for await (const text of child.stderr.pipeThrough(new TextDecoderStream())) {
      stderr = (stderr + stripVTControlCharacters(text)).slice(-agent.limits.frameBytes);
      if (Deno.args.includes("--debug")) console.error(stripVTControlCharacters(text));
    }
  })();
  const closed = (async () => {
    try {
      for await (const message of decode(child.stdout, agent.limits.frameBytes)) {
        if (message.type === "ready") {
          if (loaded) throw new Error("Duplicate agent readiness");
          if (message.handle !== agent.handle) throw new Error("Agent handle differs from its definition");
          loaded = true;
          clearTimeout(timeout);
          ready.resolve();
        } else {
          if (!loaded) throw new Error("Missing agent readiness");
          if (message.type === "event") observe(message.value);
          else {
            if (message.type === "call") {
              if (message.caller !== agent.handle) throw new Error("Child asserted an unauthenticated caller");
              if (incoming.has(message.id)) throw new Error("Duplicate outstanding incoming call");
              incoming.add(message.id);
              void (async () => {
                let bytes: Uint8Array;
                try {
                  const value = await invoke(message, connection.signal);
                  bytes = encode({ type: "result", id: message.id, value }, agent.limits.frameBytes);
                } catch (error) {
                  bytes = encode({ type: "error", id: message.id, error: diagnostic(error) }, agent.limits.frameBytes);
                }
                await writer.write(bytes);
                incoming.delete(message.id);
              })().catch((error) => {
                failure ??= error;
                connection.abort(error);
                if (!closing) {
                  try {
                    child.kill("SIGKILL");
                  } catch (killError) {
                    if (!(killError instanceof Deno.errors.NotFound)) console.error(killError);
                  }
                }
              });
              continue;
            }
            const response = pending.get(message.id);
            if (!response) throw new Error("Unexpected agent response identity");
            pending.delete(message.id);
            if (message.type === "result") response.resolve(message.value);
            else {
              const { code, message: text, detail, context } = message.error;
              response.reject(new AgentError(code, text, detail, context));
            }
          }
        }
      }
      if (!closing) throw new AgentError("ProcessFailure", "Agent connection ended unexpectedly", stderr);
    } catch (error) {
      failure ??= error;
      try {
        child.kill("SIGKILL");
      } catch (killError) {
        if (!(killError instanceof Deno.errors.NotFound)) throw killError;
      }
    } finally {
      connection.abort(failure ?? new Error("Agent connection closed"));
      clearTimeout(timeout);
      const exit = await status;
      await logs;
      failure ??= !exit.success || pending.size
        ? new AgentError("ProcessFailure", `Janet exited ${exit.code}`, stderr)
        : new AgentError("HostClosed", "Agent host closed");
      ready.reject(failure);
      for (const response of pending.values()) response.reject(failure);
      pending.clear();
    }
  })();
  void ready.promise.catch(() => {});
  return {
    process: child,
    ready: ready.promise,
    closed,
    async call(
      caller: string,
      method: string,
      params: unknown,
      imports?: Readonly<Record<string, string>>,
      signal?: AbortSignal,
    ): Promise<unknown> {
      await ready.promise;
      signal?.throwIfAborted();
      if (failure || closing) throw failure ?? new Error("Agent host is closing");
      const id = String(++sequence);
      const response = Promise.withResolvers<unknown>();
      const stopped = Promise.withResolvers<never>();
      pending.set(id, response);
      using _cancellation = signal ? addAbortListener(signal, () => stopped.reject(signal.reason)) : undefined;
      const result = Promise.race([response.promise, stopped.promise]);
      try {
        await writer.write(encode({ type: "call", id, caller, method, params, imports }, agent.limits.frameBytes));
      } catch (error) {
        pending.delete(id);
        response.reject(error);
      }
      return await result;
    },
    async close(milliseconds: number) {
      if (closing) return await closed;
      closing = true;
      connection.abort(new Error("Agent host is closing"));
      const kill = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch (error) {
          if (!(error instanceof Deno.errors.NotFound)) console.error(error);
        }
      }, milliseconds);
      try {
        await writer.close().catch(() => {});
        await closed;
      } finally {
        clearTimeout(kill);
      }
    },
  };
}
