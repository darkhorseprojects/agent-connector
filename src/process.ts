import { Connection, type Diagnostic, diagnostic, RemoteError } from "@darkhorseprojects/portable-agents";
import { stripVTControlCharacters } from "node:util";
import type { Settings } from "./config.ts";

export { type Diagnostic, diagnostic };
export const debugging = Deno.args.includes("--debug");
export function trace(event: string, { event: sourceEvent, ...data }: Record<string, unknown> = {}) {
  if (debugging) console.error(JSON.stringify({ ...data, at: new Date().toISOString(), event, sourceEvent }));
}
export class AgentError extends RemoteError {
  constructor(code: string, message: string, detail?: string, context?: Readonly<Record<string, unknown>>) {
    super({ code, message, ...(detail ? { detail } : {}), ...(context ? { context } : {}) });
  }
}
export function formatDiagnostic(value: Diagnostic, debug = Deno.args.includes("--debug")): string {
  return stripVTControlCharacters(
    [`${value.code}: ${value.message}`, debug && value.detail, debug && value.context && JSON.stringify(value.context)]
      .filter(Boolean).join("\n"),
  );
}
export type LiveAgent = ReturnType<typeof openAgent>;
export function openAgent(agent: Settings) {
  const child = new Deno.Command("janet", {
    args: ["-t", agent.janet.module],
    cwd: agent.janet.directory,
    env: {
      ...agent.janet.environment,
      PA_FRAME_BYTES: String(agent.janet.transport["frame-bytes"]),
      PA_HANDLE: agent.handle,
    },
    stdin: "piped",
    stdout: "piped",
    stderr: "piped",
  }).spawn();
  const connection = new Connection(child.stdout, child.stdin, agent.handle, agent.janet.transport["frame-bytes"]);
  const kill = () => {
    try {
      child.kill("SIGKILL");
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) console.error(error);
    }
  };
  const timeout = setTimeout(kill, agent.janet.transport["admission-seconds"] * 1000);
  void connection.ready.finally(() => clearTimeout(timeout)).catch(() => {});
  trace("agent-spawn", {
    handle: agent.handle,
    module: agent.janet.module,
    directory: agent.janet.directory,
  });
  const logs = (async () => {
    for await (const text of child.stderr.pipeThrough(new TextDecoderStream())) {
      Deno.stderr.writeSync(new TextEncoder().encode(stripVTControlCharacters(text)));
    }
  })();
  const closed = (async () => {
    await connection.closed;
    kill();
    const status = await child.status;
    await logs;
    trace("agent-exit", {
      handle: agent.handle,
      code: status.code,
      signal: status.signal,
      success: status.success,
    });
  })();
  return {
    ready: connection.ready,
    closed,
    call: connection.call.bind(connection),
    async close(milliseconds: number) {
      const timer = setTimeout(kill, milliseconds);
      try {
        await connection.close();
        await closed;
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
