import type { API } from "@discordjs/core/http-only";
import type { Limits } from "../config.ts";
import { AgentError } from "../process.ts";
import { type Delivery, formatOutput, Output, splitDiscordMessages } from "./format.ts";

export class DiscordState {
  readonly #requests = new Set<string>();
  readonly #threads = new Map<string, string | null>();
  readonly #channels = new Map<string, Promise<void>>();
  readonly #outputs = new Map<string, { id: string; content: string }>();
  readonly overlays = new Map<string, Record<string, unknown>>();
  begin(request: string) {
    if (this.#requests.has(request)) return false;
    this.#requests.add(request);
    return true;
  }
  thread(request: string, id?: string): string | undefined {
    const previous = this.#threads.get(request);
    if (!id && previous === null) {
      throw new AgentError("ThreadUncertain", "Thread creation has no receipt; inspect before repeating");
    }
    if (!id && previous) return previous;
    this.#threads.set(request, id ?? null);
  }
  async send(
    api: API,
    channel: string,
    value: unknown,
    limits: Limits,
    budget: { messages: number },
    authorize: () => Promise<void>,
    signal: AbortSignal,
  ) {
    const output = Output.parse(typeof value === "string" ? { type: "response", text: value } : value);
    const text = formatOutput(output);
    if (new TextEncoder().encode(text).length > limits.rpc_bytes) throw new Error("Output exceeds rpc_bytes");
    const { parts, file } = splitDiscordMessages(text, 2000);
    const messages: Delivery[] = parts.map((content) => ({ content }));
    if (file) messages.push({ content: "", file });
    const previous = this.#channels.get(channel) ?? Promise.resolve();
    const turn = Promise.withResolvers<void>();
    this.#channels.set(channel, turn.promise);
    await previous;
    try {
      if (limits.output_messages && budget.messages + messages.length > limits.output_messages) {
        throw new Error("Output message limit exhausted");
      }
      const target = output.id && this.#outputs.get(`${channel}:${output.id}`);
      if (output.type === "metadata" && target && target.content.length + text.length + 1 <= 2000) {
        await authorize();
        await api.channels.editMessage(channel, target.id, {
          content: `${target.content}\n${text}`,
          allowed_mentions: { parse: [] },
        }, { signal });
        target.content += `\n${text}`;
        return;
      }
      for (const [index, message] of messages.entries()) {
        signal.throwIfAborted();
        await authorize();
        budget.messages++;
        const reply = output.type === "metadata"
          ? target
          : output.reply && this.#outputs.get(`${channel}:${output.reply}`);
        const delivered = await api.channels.createMessage(channel, {
          message_reference: index === 0 && reply ? { message_id: reply.id, fail_if_not_exists: false } : undefined,
          content: message.content,
          files: message.file
            ? [{
              name: message.file.name,
              data: new TextEncoder().encode(message.file.text),
              contentType: "text/markdown; charset=utf-8",
            }]
            : undefined,
          allowed_mentions: { parse: [], replied_user: false },
        }, { signal });
        if (output.id) this.#outputs.set(`${channel}:${output.id}`, { id: delivered.id, content: message.content });
      }
    } finally {
      turn.resolve();
      if (this.#channels.get(channel) === turn.promise) this.#channels.delete(channel);
    }
  }
}
