import { Schema } from "effect";
import { splitDiscordMessages } from "./format.ts";

const options = (content: string) => ({ content, allowedMentions: { parse: [] as never[] } });
export type RenderTarget = Readonly<{ send(message: ReturnType<typeof options>, event?: number): Promise<unknown> }>;
const Id = Schema.Number.check(Schema.isInt(), Schema.isBetween({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }));
const Branch = Id;
const Coordinate = Schema.Number.check(
  Schema.isInt(),
  Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
);
const committed = { sequence: Id, event: Id, run: Id, created_at: Schema.String };
export const decodeEvent = Schema.decodeUnknownSync(
  Schema.Union([
    Schema.Struct({
      type: Schema.Literal("start"),
      ...committed,
      branch: Branch,
      root: Schema.Boolean,
      persist: Schema.Boolean,
    }),
    Schema.Struct({
      type: Schema.Literal("delta"),
      ...committed,
      branch: Branch,
      channel: Schema.Literals(["content", "reasoning"]),
      text: Schema.String,
    }),
    Schema.Struct({
      type: Schema.Literal("turn"),
      branch: Branch,
      final: Schema.Boolean,
      text: Schema.String,
      reasoning: Schema.optional(Schema.NullOr(Schema.String)),
      ...committed,
    }),
    Schema.Struct({ type: Schema.Literal("tool"), branch: Branch, call: Id, code: Schema.String, ...committed }),
    Schema.Struct({
      type: Schema.Literal("tool_result"),
      branch: Branch,
      call: Id,
      ok: Schema.Boolean,
      text: Schema.String,
      ...committed,
    }),
    Schema.Struct({ type: Schema.Literal("ambiguity"), branch: Branch, call: Id, text: Schema.String, ...committed }),
    Schema.Struct({ type: Schema.Literal("error"), branch: Branch, text: Schema.String, ...committed }),
  ]),
  { onExcessProperty: "error" },
);
const decodeResult = Schema.decodeUnknownSync(
  Schema.Struct({
    text: Schema.String,
    run: Schema.optional(Id),
    branch: Schema.optional(Id),
    start: Schema.optional(Id),
    event: Schema.optional(Id),
    parent: Coordinate,
    memory_range: Schema.Struct({ start: Coordinate, end: Coordinate }),
    created_at: Schema.optional(Schema.String),
    tool_usage: Coordinate,
    revision: Schema.String,
    context_unit: Schema.Literal("utf8-quarter-byte"),
    usage: Schema.Struct({ reported_total: Coordinate, budget_accounted: Coordinate, unreported: Coordinate }),
  }),
  { onExcessProperty: "error" },
);

export class DiscordRenderer {
  #pending = "";
  #root?: number;
  #final = false;
  #sent = 0;
  readonly #events = new Set<number>();

  constructor(readonly target: RenderTarget, readonly maximum: number, readonly json: boolean) {}

  append(text: string): void {
    if (this.#pending.length + text.length > this.maximum * 2000) {
      throw new Error("agent output exceeds configured message limit");
    }
    this.#pending += text;
  }

  write(text: string): void {
    if (text.trim()) this.append((this.#pending.trim() ? "\n\n" : "") + text);
  }

  async event(text: string) {
    const event = decodeEvent(JSON.parse(text));
    if (event.type === "start") {
      if (event.root) {
        if (this.#root !== undefined && this.#root !== event.branch) throw new Error("root branch changed");
        this.#root = event.branch;
      }
      return event;
    }
    if (event.branch !== this.#root || event.type === "delta") return event;
    if (event.event !== undefined && this.#events.has(event.event)) return event;
    if (event.type === "turn") {
      const parts: string[] = [];
      if (event.reasoning?.trim()) parts.push(event.reasoning.trimEnd().replace(/\r\n?/g, "\n").replace(/^/gm, "> "));
      if (event.text.trim()) parts.push(event.text);
      await this.#send(parts.join("\n\n"), event.event);
      this.#final = event.final;
    }
    if (event.type === "tool" || event.type === "tool_result") {
      const text = event.type === "tool" ? event.code : event.text;
      const language = event.type === "tool" ? "janet" : "text";
      let length = 3;
      for (const [ticks] of text.matchAll(/`+/g)) length = Math.max(length, ticks.length + 1);
      const fence = "`".repeat(length);
      await this.#send(`${fence}${language}\n${text}\n${fence}`, event.event);
    }
    if (event.type === "ambiguity" || event.type === "error") await this.#send(event.text, event.event);
    if (event.event !== undefined) this.#events.add(event.event);
    return event;
  }

  async result(text: string): Promise<void> {
    if (this.json) {
      const result = decodeResult(JSON.parse(text));
      if (result.branch !== undefined && this.#root !== undefined && result.branch !== this.#root) {
        throw new Error("terminal result has the wrong branch");
      }
      if (!this.#final) await this.#send(result.text, result.event);
      if (result.event !== undefined) {
        if (
          result.start === undefined || result.created_at === undefined || result.run === undefined ||
          result.branch === undefined
        ) throw new Error("durable result lacks coordinates");
        const range = result.memory_range;
        await this.#send(
          `-# result #${result.event} · start #${result.start} · parent ${
            result.parent ? `#${result.parent}` : "none"
          } · memory [${range.start},${range.end}] · ${result.created_at}`,
          result.event,
        );
      }
      return;
    }
    await this.#send(this.#pending);
    this.#pending = "";
    await this.#send(text);
  }

  async #send(text: string, event?: number): Promise<void> {
    if (!text.trim()) return;
    const messages = splitDiscordMessages(text);
    if (this.#sent + messages.length > this.maximum) throw new Error("agent output exceeds configured message limit");
    for (const message of messages) {
      await this.target.send(options(message), event);
      this.#sent++;
    }
  }
}
