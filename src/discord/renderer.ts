import * as Schema from "effect/Schema";
import { splitDiscordMessages } from "./format.ts";
import type { Delivery } from "../store.ts";
const Id = Schema.Number.check(Schema.isInt(), Schema.isBetween({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }));
const Coordinate = Schema.Number.check(
  Schema.isInt(),
  Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
);
const optionalText = Schema.optional(Schema.String);
const status = Schema.Literals(["complete", "tools", "refused", "truncated", "blocked", "invalid"]);
const identity = {
  run: Id,
  branch: Id,
  execution: Schema.String,
  persist: Schema.Boolean,
  author: Schema.String,
  at: Schema.String,
  sequence: Id,
  world: Schema.Struct({
    file: optionalText,
    path: optionalText,
    ref: optionalText,
    base: optionalText,
    revision: optionalText,
  }),
};
const committed = { ...identity, event: Schema.NullOr(Id) };
const response = {
  text: Schema.String,
  status,
  usage: Schema.optional(Schema.Unknown),
  message: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
};
const eventFields = {
  start: { root: Schema.Boolean },
  turn: { ...response, final: Schema.Boolean },
  model: { ...response, role: Schema.Literals(["chat", "rerank"]), results: Schema.optional(Schema.Unknown) },
  tool: { call: Id, code: Schema.String },
  tool_result: { call: Id, ok: Schema.Boolean, text: Schema.String },
  ambiguity: { call: Id, text: Schema.String },
  error: { text: Schema.String },
  saved: {
    text: Schema.String,
    ref: Schema.String,
    before: optionalText,
    after: Schema.String,
    pushed: Schema.Boolean,
  },
};
type Frame = {
  [K in keyof typeof eventFields]:
    & { type: K }
    & Schema.Struct<typeof committed>["Type"]
    & Schema.Struct<typeof eventFields[K]>["Type"];
}[keyof typeof eventFields];
export const decodeEvent = Schema.decodeUnknownSync(
  Schema.Union(
    Object.entries(eventFields).map(([type, fields]) =>
      Schema.Struct({ type: Schema.Literal(type), ...committed, ...fields })
    ),
  ),
  { onExcessProperty: "error" },
) as (value: unknown) => Frame;
const decodeResult = Schema.decodeUnknownSync(
  Schema.Struct({
    ...committed,
    ...eventFields.turn,
    type: Schema.Literal("turn"),
    final: Schema.Literal(true),
    start: Schema.NullOr(Id),
    parent: Coordinate,
    memory_range: Schema.Struct({ start: Coordinate, end: Coordinate }),
    tool_usage: Coordinate,
    context_unit: Schema.Literal("token-estimate"),
    usage: Schema.Struct({ reported_total: Coordinate, unreported: Coordinate }),
  }),
  { onExcessProperty: "error" },
);
type Anchor = Pick<Frame, "execution" | "sequence" | "event" | "persist" | "world" | "branch" | "author" | "at">;

export class DiscordRenderer {
  #root?: string;

  event(value: unknown, terminal = false) {
    const result = terminal ? decodeResult(value) : undefined;
    const event = result ?? decodeEvent(value);
    if (result && this.#root !== undefined && result.execution !== this.#root) {
      throw new Error("terminal result has the wrong execution");
    }
    if (event.type === "start") {
      if (event.root) {
        if (this.#root !== undefined && this.#root !== event.execution) throw new Error("root execution changed");
        this.#root = event.execution;
      }
      return { frame: event, messages: [] };
    }
    let text: string;
    let part: string = event.type;
    if (event.type === "turn" || event.type === "model") {
      const parts: string[] = [];
      const message = event.message;
      const reasoning = [
        ...new Set([
          message?.reasoning_content,
          message?.reasoning,
          ...(Array.isArray(message?.reasoning_details)
            ? message.reasoning_details.map((item) =>
              item && typeof item === "object" && "text" in item ? String(item.text) : JSON.stringify(item)
            )
            : []),
        ].filter((value): value is string => typeof value === "string" && !!value.trim())),
      ].join("\n");
      if (reasoning) parts.push(reasoning.trimEnd().replace(/\r\n?/g, "\n").replace(/^/gm, "> "));
      if (event.text.trim()) parts.push(event.text);
      if (Array.isArray(message?.content)) {
        const other = message.content.filter((part: { type?: unknown }) => part?.type !== "text");
        if (other.length) parts.push(this.#code(JSON.stringify(other), "json"));
      }
      if (message?.tool_calls && ["invalid", "truncated"].includes(event.status)) {
        parts.push(this.#code(JSON.stringify(message.tool_calls), "json"));
      }
      if (message) {
        const extra = Object.fromEntries(
          Object.entries(message).filter(([key]) =>
            !["role", "content", "refusal", "tool_calls", "reasoning", "reasoning_content", "reasoning_details"]
              .includes(key)
          ),
        );
        if (Object.keys(extra).length) parts.push(this.#code(JSON.stringify(extra), "json"));
      }
      if (event.status !== "complete" && event.status !== "tools") parts.push(`[${event.status}]`);
      if (!parts.length) parts.push("[empty model response]");
      if (event.type === "model") parts.unshift(`**${event.role} model outcome**`);
      text = parts.join("\n\n");
      part = "response";
    } else if (event.type === "tool" || event.type === "tool_result") {
      text = this.#code(event.type === "tool" ? event.code : event.text, event.type === "tool" ? "janet" : "text");
    } else if (event.type === "saved") {
      text = `Saved ${event.ref} @ ${event.after.slice(0, 7)}${event.pushed ? " · pushed" : ""}\n${event.text}`;
    } else text = event.text;
    const messages = this.#messages(text, event, part);
    if (result) {
      messages.push(...this.#messages(
        result.persist
          ? `-# result #${result.event} · start #${result.start} · parent ${
            result.parent || "none"
          } · memory [${result.memory_range.start},${result.memory_range.end}]`
          : "-# temporary result · no durable history",
        result,
        "coordinates",
      ));
    }
    return { frame: event, messages };
  }

  #code(text: string, language: string): string {
    let length = 3;
    for (const [ticks] of text.matchAll(/`+/g)) length = Math.max(length, ticks.length + 1);
    const fence = "`".repeat(length);
    return `${fence}${language}\n${text}\n${fence}`;
  }

  #messages(text: string, event: Anchor, part: string): Delivery[] {
    if (!text.trim()) return [];
    const world = event.world;
    const footer = `-# ${event.event === null ? `${event.execution}:${event.sequence}` : `#${event.event}`} · author=${
      JSON.stringify(event.author)
    } · ${event.at} · self ${event.branch}:${event.execution.slice(0, 6)}${event.persist ? "" : " · temporary"}${
      world.ref ? ` · ${world.ref}` : ""
    }${world.revision ? ` @ ${world.revision.slice(0, 7)}` : " · unsaved"}`;
    return splitDiscordMessages(text, 2000 - footer.length - 2).map((message, index) => ({
      content: `${message}\n\n${footer}`,
      key: `${event.execution}:${event.sequence}:${part}:${index}`,
      persistent: event.persist,
    }));
  }
}
