import { type Diagnostic, diagnostic, RemoteError } from "@darkhorseprojects/portable-agents";
import { stripVTControlCharacters } from "node:util";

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
