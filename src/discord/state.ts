import { isDeepStrictEqual } from "node:util";
import { Notification } from "../interaction.ts";
import { type Delivery, render, splitDiscordMessages } from "./format.ts";
import { createHmac } from "node:crypto";
import { DiscordSnowflake } from "@sapphire/snowflake";
import { AllowedMentionsTypes } from "discord-api-types/v10";
import type { API } from "@discordjs/core/http-only";
import { AgentError, type Diagnostic, diagnostic } from "../process.ts";
import type { Deployment, InvocationContext, Limits } from "../config.ts";

export type RouteTicket = {
  context: InvocationContext;
  profile: string;
  deployment: string;
  request: string;
  signature: string;
  expires: number | null;
  state?: unknown;
  admission?: { work: unknown; state?: unknown };
};
type Selection = { options: Record<string, unknown>; state?: unknown; ticket?: string };
type Receipt = Delivery & {
  ticket: string;
  channel: string;
  attempted?: boolean;
  message?: string;
  error?: Diagnostic;
};

export class DiscordState {
  readonly #positions = new Map<string, string>();
  readonly #cursors: Record<string, unknown> = {};
  readonly #sessions = new Map<string, Selection>();
  readonly #tickets = new Map<string, RouteTicket>();
  readonly #deliveries = new Map<string, Receipt>();
  readonly #outputs = new Set<string>();
  readonly #channels = new Map<string, Promise<void>>();
  readonly #partials = new Map<string, { text: string; sent: string; index: number }>();
  readonly #busy = new Map<string, Set<string>>();
  scope(id: string) {
    return this.#tickets.get(id);
  }
  restore(id: string, scope: RouteTicket) {
    this.#tickets.set(id, scope);
  }
  busy(channel: string) {
    return Boolean(this.#busy.get(channel)?.size);
  }
  constructor(readonly signal: AbortSignal) {}
  session(context: InvocationContext) {
    const key = JSON.stringify([context.application, context.policy, context.member, context.channel]);
    let selected = this.#sessions.get(key);
    if (!selected) {
      selected = { options: {} };
      this.#sessions.set(key, selected);
    }
    return selected;
  }
  reset(context: InvocationContext) {
    const selected = this.session(context);
    selected.options = {};
    selected.state = undefined;
    selected.ticket = undefined;
  }
  issue(
    definition: Deployment,
    context: InvocationContext,
    profile: string,
    request: string,
    signature: string,
    secret: string,
  ) {
    for (const [id, route] of this.#tickets) {
      if (route.request !== request || route.profile !== profile) continue;
      if (route.signature !== signature || JSON.stringify(route.context) !== JSON.stringify(context)) {
        throw new Error("Transport request reused with different input");
      }
      return { id, route };
    }
    const route: RouteTicket = {
      context,
      profile,
      request,
      signature,
      deployment: definition.deployment,
      expires: definition.policies[profile].limits.grant_lifetime_ms
        ? DiscordSnowflake.timestampFrom(context.message) + definition.policies[profile].limits.grant_lifetime_ms
        : null,
    };
    const payload = Buffer.from(JSON.stringify(route)).toString("base64url");
    const id = `${payload}.${createHmac("sha256", secret).update(payload).digest("base64url")}`;
    route.state = this.session(context).state;
    this.#tickets.set(id, route);
    this.session(context).ticket = id;
    return { id, route };
  }
  admitted(id: string, value: { work: unknown; state?: unknown }) {
    const route = this.#tickets.get(id)!;
    route.admission = value;
    const selected = this.session(route.context);
    if (selected.ticket === id) selected.state = value.state ?? selected.state;
  }
  observations() {
    return this.#cursors;
  }
  cursor(key: string) {
    return this.#positions.get(key);
  }
  advance(key: string, value: string) {
    const previous = this.#positions.get(key);
    if (!previous || BigInt(value) > BigInt(previous)) this.#positions.set(key, value);
  }
  thread(key: string, id?: string): string | undefined {
    key = `thread:${key}`;
    const previous = this.#positions.get(key);
    if (!id && previous === "attempted") {
      throw new AgentError("ThreadUncertain", "Thread creation has no receipt; inspect before repeating");
    }
    if (!id && previous) return previous;
    this.#positions.set(key, id ?? "attempted");
  }
  stage(value: unknown, limits: Limits) {
    const maximum = limits.output_messages;
    const maximumBytes = limits.rpc_bytes;
    const event = Notification.parse(value);
    const route = event.context ? this.#tickets.get(event.context) : undefined;
    if (!route) {
      if (event.kind === "message") this.#cursors[event.stream] = event.cursor;
      return false;
    }
    const work = JSON.stringify(event.work);
    if (event.kind === "busy") {
      const active = this.#busy.get(route.context.channel) ?? new Set<string>();
      if (event.value) active.add(work);
      else active.delete(work);
      this.#busy.set(route.context.channel, active);
      return false;
    }
    const id = event.kind === "delta" ? event.item : event.output.id;
    const key = JSON.stringify([event.stream, id]);
    if (this.#outputs.has(key)) return false;
    const partial = this.#partials.get(key) ?? { text: "", sent: "", index: 0 };
    let messages: Delivery[];
    if (event.kind === "delta") {
      partial.text += event.output.text;
      if (new TextEncoder().encode(partial.sent + partial.text).length > maximumBytes) {
        throw new Error("Preview exceeds rpc_bytes");
      }
      this.#partials.set(key, partial);
      messages = [];
      while (partial.text.length > 2000) {
        const code = event.output.format === "code" && !partial.text.includes("```");
        const limit = code ? 1980 : event.output.format === "quote" ? 1800 : 2000;
        let end = partial.text.lastIndexOf("\n\n", limit);
        if (code || !/[\\[\]`*_<>~]/.test(partial.text.slice(0, limit))) {
          if (end < limit / 2) end = partial.text.lastIndexOf(" ", limit);
          if (end < limit / 2) end = limit;
        }
        if (end <= 0 || !code && /[\\[\]`*_<>~]/.test(partial.text.slice(0, end))) break;
        if (/[\uDC00-\uDFFF]/.test(partial.text[end])) end--;
        if (partial.text[end - 1] === "\r" && partial.text[end] === "\n") end--;
        const text = partial.text.slice(0, end);
        const rendered = splitDiscordMessages(text, 2000, event.output.format, event.output.language);
        if (rendered.file || rendered.parts.length !== 1) break;
        messages.push({
          key: JSON.stringify([event.stream, id, "preview", partial.index++]),
          content: rendered.parts[0],
        });
        partial.sent += text;
        partial.text = partial.text.slice(end);
      }
    } else {
      if (!event.output.text.startsWith(partial.sent)) throw new Error("Completed output changed an emitted prefix");
      messages = render(
        { ...event, output: { ...event.output, text: event.output.text.slice(partial.sent.length) } },
        maximumBytes,
      );
      this.#partials.delete(key);
      this.#outputs.add(key);
    }
    if (
      maximum &&
      messages.length + [...this.#deliveries.values()].filter((item) => item.ticket === event.context).length > maximum
    ) throw new Error("Output message limit exhausted");
    for (const message of messages) {
      if (this.#deliveries.has(message.key)) throw new Error("Output delivery identity reused");
      this.#deliveries.set(message.key, { ...message, ticket: event.context!, channel: route.context.channel });
    }
    if (event.kind === "message") {
      const selected = this.session(route.context);
      if (
        selected.ticket === event.context && event.state !== undefined &&
        isDeepStrictEqual(route.admission?.work, event.work)
      ) {
        selected.state = event.state;
      }
      this.#cursors[event.stream] = event.cursor;
    }
    return messages.length > 0;
  }
  async flush(api: API, authorize: (ticket: RouteTicket) => Promise<void>) {
    const channels = new Set(
      [...this.#deliveries.values()].filter((item) => !item.attempted && !item.error).map((item) => item.channel),
    );
    await Promise.all([...channels].map((channel) => {
      const previous = this.#channels.get(channel) ?? Promise.resolve();
      const active = previous.then(async () => {
        for (;;) {
          const record = [...this.#deliveries.values()].find((item) =>
            item.channel === channel && !item.attempted && !item.error
          );
          if (!record) break;
          try {
            this.signal.throwIfAborted();
            await authorize(this.#tickets.get(record.ticket)!);
            record.attempted = true;
            const referenced = record.reply ? this.#deliveries.get(record.reply) : undefined;
            record.message = (await api.channels.createMessage(channel, {
              content: record.content,
              message_reference: referenced?.message && referenced.channel === channel
                ? { message_id: referenced.message, fail_if_not_exists: false }
                : undefined,
              files: record.file
                ? [{
                  name: record.file.name,
                  data: new TextEncoder().encode(record.file.text),
                  contentType: record.file.name.endsWith(".json") ? "application/json" : "text/plain; charset=utf-8",
                }]
                : undefined,
              allowed_mentions: { parse: [] as AllowedMentionsTypes[], replied_user: false },
            }, { signal: this.signal })).id;
          } catch (error) {
            record.error = diagnostic(error);
            console.error(record.error);
          }
        }
      }).finally(() => {
        if (this.#channels.get(channel) === active) this.#channels.delete(channel);
      });
      this.#channels.set(channel, active);
      return active;
    }));
  }
}
