import type { API } from "@discordjs/core/http-only";
import type { Limits } from "../config.ts";
import { AgentError } from "../process.ts";
import { type Delivery, splitDiscordMessages } from "./format.ts";

export class DiscordState {
  readonly #requests = new Set<string>();
  readonly #threads = new Map<string, string | null>();
  readonly #channels = new Map<string, Promise<void>>();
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
    text: string,
    limits: Limits,
    budget: { messages: number },
    authorize: () => Promise<void>,
    signal: AbortSignal,
  ) {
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
      for (const message of messages) {
        signal.throwIfAborted();
        await authorize();
        budget.messages++;
        await api.channels.createMessage(channel, {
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
      }
    } finally {
      turn.resolve();
      if (this.#channels.get(channel) === turn.promise) this.#channels.delete(channel);
    }
  }
}
