import { isDeepStrictEqual } from "node:util";
import { OutputEvent, type PendingOutput } from "../interaction.ts";
import { type Delivery, render } from "./format.ts";
import { AllowedMentionsTypes } from "discord-api-types/v10";
import type { API } from "@discordjs/core/http-only";
import { AgentError, type Diagnostic, diagnostic } from "../process.ts";
import type { Deployment, InvocationContext } from "../config.ts";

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
  readonly #outputs = new Map<string, PendingOutput>();
  readonly #channels = new Map<string, Promise<void>>();
  constructor(
    readonly maximum: number,
    readonly maximumBytes: number,
    readonly signal: AbortSignal,
  ) {}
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
  ) {
    for (const [id, route] of this.#tickets) {
      if (route.request !== request || route.profile !== profile) continue;
      if (route.signature !== signature || JSON.stringify(route.context) !== JSON.stringify(context)) {
        throw new Error("Transport request reused with different input");
      }
      return { id, route };
    }
    const id = crypto.randomUUID();
    const route: RouteTicket = {
      context,
      profile,
      request,
      signature,
      deployment: definition.deployment,
      expires: definition.limits.grant_lifetime_ms ? Date.now() + definition.limits.grant_lifetime_ms : null,
      state: this.session(context).state,
    };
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
  stage(value: unknown) {
    const event = OutputEvent.parse(value);
    const route = event.context ? this.#tickets.get(event.context) : undefined;
    if (!route) {
      this.#cursors[event.stream] = event.cursor;
      return false;
    }
    const key = JSON.stringify([event.stream, event.output.id]);
    const previous = this.#outputs.get(key);
    if (previous && event.output.revision <= previous.revision) return false;
    const { output, messages } = render(event, previous, this.maximumBytes);
    if (
      this.maximum &&
      messages.length + [...this.#deliveries.values()].filter((item) => item.ticket === event.context).length >
        this.maximum
    ) throw new Error("Output message limit exhausted");
    for (const message of messages) {
      if (this.#deliveries.has(message.key)) throw new Error("Output delivery identity reused");
      this.#deliveries.set(message.key, { ...message, ticket: event.context!, channel: route.context.channel });
    }
    this.#outputs.set(key, output);
    const selected = this.session(route.context);
    if (
      selected.ticket === event.context && event.state !== undefined &&
      isDeepStrictEqual(route.admission?.work, event.work)
    ) selected.state = event.state;
    this.#cursors[event.stream] = event.cursor;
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
