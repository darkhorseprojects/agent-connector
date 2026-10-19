import { Schema } from "effect";
import { splitDiscordMessages } from "./format.ts";

const options = (content: string) => ({ content, allowedMentions: { parse: [] as never[] } });
export type RenderTarget = Readonly<{
  send(message: ReturnType<typeof options>, key: string, persistent: boolean): Promise<unknown>;
}>;
const Id = Schema.Number.check(Schema.isInt(), Schema.isBetween({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }));
const Coordinate = Schema.Number.check(
  Schema.isInt(),
  Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
);
const nullableText = Schema.NullOr(Schema.String);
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
    file: nullableText,
    path: nullableText,
    ref: nullableText,
    base: nullableText,
    revision: nullableText,
  }),
};
const committed = { ...identity, event: Schema.NullOr(Id) };
const response = {
  text: Schema.String,
  reasoning: nullableText,
  details: Schema.Array(Schema.Unknown),
  status,
  usage: Schema.Unknown,
  message: Schema.Unknown,
};
export const decodeEvent = Schema.decodeUnknownSync(
  Schema.Union([
    Schema.Struct({ type: Schema.Literal("start"), ...committed, root: Schema.Boolean }),
    Schema.Struct({
      type: Schema.Literal("turn"),
      ...committed,
      ...response,
      final: Schema.Boolean,
      content: Schema.Unknown,
      refusal: nullableText,
      tools: Schema.Unknown,
      finish_reason: nullableText,
    }),
    Schema.Struct({
      type: Schema.Literal("model"),
      ...committed,
      ...response,
      role: Schema.Literals(["chat", "rerank"]),
      results: Schema.Unknown,
    }),
    Schema.Struct({ type: Schema.Literal("tool"), call: Id, code: Schema.String, ...committed }),
    Schema.Struct({
      type: Schema.Literal("tool_result"),
      call: Id,
      ok: Schema.Boolean,
      text: Schema.String,
      ...committed,
    }),
    Schema.Struct({ type: Schema.Literal("ambiguity"), call: Id, text: Schema.String, ...committed }),
    Schema.Struct({ type: Schema.Literal("error"), text: Schema.String, ...committed }),
    Schema.Struct({
      type: Schema.Literal("saved"),
      text: Schema.String,
      ref: Schema.String,
      before: nullableText,
      after: Schema.String,
      pushed: Schema.Boolean,
      ...committed,
    }),
  ]),
  { onExcessProperty: "error" },
);
const decodeResult = Schema.decodeUnknownSync(
  Schema.Struct({
    ...committed,
    text: Schema.String,
    status,
    start: Schema.NullOr(Id),
    parent: Coordinate,
    memory_range: Schema.Struct({ start: Coordinate, end: Coordinate }),
    tool_usage: Coordinate,
    context_unit: Schema.Literal("token-estimate"),
    usage: Schema.Struct({ reported_total: Coordinate, unreported: Coordinate }),
  }),
  { onExcessProperty: "error" },
);
type Frame = ReturnType<typeof decodeEvent>;
type Anchor = Pick<Frame, "execution" | "sequence" | "event" | "persist" | "world" | "branch" | "author" | "at">;

export class DiscordRenderer {
  #root?: string;
  #sent = 0;
  readonly #events = new Set<string>();
  readonly #final = new Set<string>();

  constructor(readonly target: RenderTarget, readonly maximum: number) {}

  async event(text: string) {
    const event = decodeEvent(JSON.parse(text));
    if (event.type === "start") {
      if (event.root) {
        if (this.#root !== undefined && this.#root !== event.execution) throw new Error("root execution changed");
        this.#root = event.execution;
      }
      return event;
    }
    const key = `${event.execution}:${event.sequence}`;
    if (this.#events.has(key)) return event;
    if (event.type === "turn" || event.type === "model") {
      const parts: string[] = [];
      const reasoning = [
        ...new Set([
          event.reasoning,
          ...event.details.map((item) =>
            item && typeof item === "object" && "text" in item ? String(item.text) : JSON.stringify(item)
          ),
        ].filter((value): value is string => typeof value === "string" && !!value.trim())),
      ].join("\n");
      if (reasoning) parts.push(reasoning.trimEnd().replace(/\r\n?/g, "\n").replace(/^/gm, "> "));
      if (event.text.trim()) parts.push(event.text);
      if (event.type === "turn" && Array.isArray(event.content)) {
        const other = event.content.filter((part: { type?: unknown }) => part?.type !== "text");
        if (other.length) parts.push(this.#code(JSON.stringify(other), "json"));
      }
      if (event.type === "turn" && event.tools && ["invalid", "truncated"].includes(event.status)) {
        parts.push(this.#code(JSON.stringify(event.tools), "json"));
      }
      if (event.message && typeof event.message === "object") {
        const extra = Object.fromEntries(
          Object.entries(event.message).filter(([key]) =>
            !["role", "content", "refusal", "tool_calls", "reasoning", "reasoning_content", "reasoning_details"]
              .includes(key)
          ),
        );
        if (Object.keys(extra).length) parts.push(this.#code(JSON.stringify(extra), "json"));
      }
      if (event.status !== "complete" && event.status !== "tools") parts.push(`[${event.status}]`);
      if (!parts.length) parts.push("[empty model response]");
      if (event.type === "model") parts.unshift(`**${event.role} model outcome**`);
      await this.#send(parts.join("\n\n"), event, "response");
      if (event.type === "turn" && event.final) this.#final.add(event.execution);
    } else if (event.type === "tool" || event.type === "tool_result") {
      await this.#send(
        this.#code(event.type === "tool" ? event.code : event.text, event.type === "tool" ? "janet" : "text"),
        event,
        event.type,
      );
    } else if (event.type === "saved") {
      await this.#send(
        `Saved ${event.ref} @ ${event.after.slice(0, 7)}${event.pushed ? " · pushed" : ""}\n${event.text}`,
        event,
        "saved",
      );
    } else {
      await this.#send(event.text, event, event.type);
    }
    this.#events.add(key);
    return event;
  }

  async result(text: string): Promise<void> {
    const result = decodeResult(JSON.parse(text));
    if (this.#root !== undefined && result.execution !== this.#root) {
      throw new Error("terminal result has the wrong execution");
    }
    if (!this.#final.has(result.execution)) await this.#send(result.text, result, "result");
    await this.#send(
      result.persist
        ? `-# result #${result.event} · start #${result.start} · parent ${
          result.parent || "none"
        } · memory [${result.memory_range.start},${result.memory_range.end}]`
        : "-# temporary result · no durable history",
      result,
      "coordinates",
    );
  }

  #code(text: string, language: string): string {
    let length = 3;
    for (const [ticks] of text.matchAll(/`+/g)) length = Math.max(length, ticks.length + 1);
    const fence = "`".repeat(length);
    return `${fence}${language}\n${text}\n${fence}`;
  }

  async #send(text: string, event: Anchor, part: string): Promise<void> {
    if (!text.trim()) return;
    const world = event.world;
    const footer = `-# ${event.event === null ? `${event.execution}:${event.sequence}` : `#${event.event}`} · author=${
      JSON.stringify(event.author)
    } · ${event.at} · self ${event.branch}:${event.execution.slice(0, 6)}${event.persist ? "" : " · temporary"}${
      world.ref ? ` · ${world.ref}` : ""
    }${world.revision ? ` @ ${world.revision.slice(0, 7)}` : " · unsaved"}`;
    const messages = splitDiscordMessages(text, 2000 - footer.length - 2).map((message) => `${message}\n\n${footer}`);
    if (this.#sent + messages.length > this.maximum) throw new Error("agent output exceeds configured message limit");
    for (const [index, message] of messages.entries()) {
      await this.target.send(options(message), `${event.execution}:${event.sequence}:${part}:${index}`, event.persist);
      this.#sent++;
    }
  }
}
