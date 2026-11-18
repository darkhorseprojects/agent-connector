import type { API } from "@discordjs/core/http-only";
import type { Limits } from "../config.ts";
import { type Delivery, formatOutput, Output, splitDiscordMessages } from "./format.ts";

export type DeliveryBudget = { messages: number; outputs: Map<string, { id: string; content: string }> };

export class DiscordState {
  readonly #requests = new Set<string>();
  readonly #channels = new Map<string, Promise<void>>();
  readonly overlays = new Map<string, Record<string, unknown>>();
  begin(request: string) {
    if (this.#requests.has(request)) return false;
    this.#requests.add(request);
    return true;
  }
  end(request: string) {
    this.#requests.delete(request);
  }
  async send(
    api: API,
    channel: string,
    value: unknown,
    limits: Limits,
    budget: DeliveryBudget,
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
      const target = output.id && budget.outputs.get(output.id);
      if (output.type === "metadata" && target && target.content.length + text.length + 1 <= 2000) {
        await authorize();
        await api.channels.editMessage(channel, target.id, {
          content: `${target.content}\n${text}`,
          allowed_mentions: { parse: [] },
        }, { signal });
        target.content += `\n${text}`;
        return;
      }
      if (limits.output_messages && budget.messages + messages.length > limits.output_messages) {
        throw new Error("Output message limit exhausted");
      }
      for (const [index, message] of messages.entries()) {
        signal.throwIfAborted();
        await authorize();
        budget.messages++;
        const reply = output.type === "metadata" ? target : output.reply && budget.outputs.get(output.reply);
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
        if (output.id) budget.outputs.set(output.id, { id: delivered.id, content: message.content });
      }
    } finally {
      turn.resolve();
      if (this.#channels.get(channel) === turn.promise) this.#channels.delete(channel);
    }
  }
}
