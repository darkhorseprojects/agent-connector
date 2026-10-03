import { Schema } from "effect";
import { splitDiscordMessages } from "./format.ts";

const options = (content: string) => ({ content, allowedMentions: { parse: [] as never[] } });
export type RenderTarget = Readonly<{ send(message: ReturnType<typeof options>): Promise<unknown> }>;
const Id = Schema.Number.check(Schema.isInt(), Schema.isBetween({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }));
const Coordinate = Schema.Number.check(
  Schema.isInt(),
  Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
);
const decodeEvent = Schema.decodeUnknownSync(
  Schema.Union([
    Schema.Struct({ type: Schema.Literal("start"), branch: Id, root: Schema.Boolean }),
    Schema.Struct({
      type: Schema.Literal("delta"),
      branch: Id,
      channel: Schema.Literals(["content", "reasoning"]),
      text: Schema.String,
    }),
    Schema.Struct({ type: Schema.Literal("turn"), branch: Id, final: Schema.Boolean }),
    Schema.Struct({ type: Schema.Literal("tool"), branch: Id, call: Id, code: Schema.String }),
    Schema.Struct({
      type: Schema.Literal("tool_result"),
      branch: Id,
      call: Id,
      ok: Schema.Boolean,
      text: Schema.String,
    }),
  ]),
  { onExcessProperty: "error" },
);
const decodeResult = Schema.decodeUnknownSync(
  Schema.Struct({
    text: Schema.String,
    run: Id,
    branch: Id,
    start: Id,
    event: Id,
    parent: Coordinate,
    through: Coordinate,
    usage: Schema.Struct({ total_tokens: Coordinate }),
  }),
  { onExcessProperty: "error" },
);

export class DiscordRenderer {
  #pending: { channel: "content" | "reasoning"; text: string }[] = [];
  #root?: number;
  #final = false;
  #sent = 0;

  constructor(readonly target: RenderTarget, readonly maximum: number, readonly json: boolean) {}

  append(text: string): void {
    const chunk = this.#pending.at(-1);
    if (chunk) chunk.text += text;
    else this.#pending.push({ channel: "content", text });
  }

  write(text: string): void {
    if (text.trim()) this.append((this.#pending.at(-1)?.text.trim() ? "\n\n" : "") + text);
  }

  async event(text: string) {
    const event = decodeEvent(JSON.parse(text));
    if (event.type === "start") {
      if (event.root) {
        if (this.#root !== undefined) throw new Error("duplicate root branch");
        this.#root = event.branch;
      }
      return event;
    }
    if (event.branch !== this.#root) return event;
    if (event.type === "delta" && event.text) {
      if (event.channel !== this.#pending.at(-1)?.channel) {
        this.#pending.push({ channel: event.channel, text: "" });
      }
      this.append(event.text);
    }
    if (event.type === "turn") {
      const parts: string[] = [];
      for (const chunk of this.#pending) {
        if (!chunk.text.trim()) continue;
        parts.push(
          chunk.channel === "reasoning"
            ? chunk.text.trimEnd().replace(/\r\n?/g, "\n").replace(/^/gm, "> ")
            : chunk.text,
        );
      }
      await this.#send(parts.join("\n\n"));
      this.#pending = [];
      this.#final = event.final;
    }
    if (event.type === "tool" || event.type === "tool_result") {
      const text = event.type === "tool" ? event.code : event.text;
      const language = event.type === "tool" ? "lua" : "text";
      let length = 3;
      for (const [ticks] of text.matchAll(/`+/g)) length = Math.max(length, ticks.length + 1);
      const fence = "`".repeat(length);
      await this.#send(`${fence}${language}\n${text}\n${fence}`);
    }
    return event;
  }

  async result(text: string): Promise<void> {
    if (this.json) {
      const result = decodeResult(JSON.parse(text));
      if (this.#root !== undefined && result.branch !== this.#root) {
        throw new Error("terminal result has the wrong branch");
      }
      if (!this.#final) await this.#send(result.text);
      await this.#send(
        `-# result #${result.event} · start #${result.start} · parent ${
          result.parent ? `#${result.parent}` : "none"
        } · memory #${result.through}`,
      );
      return;
    }
    await this.#send(this.#pending.map((chunk) => chunk.text).join("\n\n"));
    this.#pending = [];
    await this.#send(text);
  }

  async #send(text: string): Promise<void> {
    if (!text.trim()) return;
    const messages = splitDiscordMessages(text);
    if (this.#sent + messages.length > this.maximum) throw new Error("agent output exceeds configured message limit");
    for (const message of messages) {
      await this.target.send(options(message));
      this.#sent++;
    }
  }
}
