import { join } from "node:path";
import { AllowedMentionsTypes } from "discord-api-types/v10";
import type { API } from "@discordjs/core/http-only";
import { AgentError, type Diagnostic, diagnostic } from "../runtime/agent.ts";
import type { Deployment, InvocationContext } from "../config.ts";

export type Delivery = { key: string; content: string; reply?: string; file?: { name: string; text: string } };
export type RouteTicket = {
  context: InvocationContext;
  profile: string;
  deployment: string;
  request: string;
  signature: string;
  expires: number | null;
  retain: boolean;
  state?: unknown;
  admission?: { work?: unknown; state?: unknown };
};
type Selection = { state?: unknown; work?: unknown; ticket?: string; retain: boolean };
type Receipt = Delivery & {
  ticket: string;
  channel: string;
  retain: boolean;
  attempted?: string;
  message?: string;
  error?: Diagnostic;
};
type Incident = { source: string; id: string; kind: string; created_at: string; data: Diagnostic };
type State = {
  positions: Record<string, string>;
  cursors: Record<string, string>;
  sessions: Record<string, Selection>;
  tickets: Record<string, RouteTicket>;
  deliveries: Record<string, Receipt>;
  incidents: Record<string, Incident[]>;
};

export class DiscordState {
  readonly #path: string;
  readonly #data: State;
  readonly #channels = new Map<string, Promise<void>>();
  constructor(readonly directory: string, readonly maximum: number, readonly signal: AbortSignal) {
    this.#path = join(directory, ".agc", "discord.json");
    let data: State = { positions: {}, cursors: {}, sessions: {}, tickets: {}, deliveries: {}, incidents: {} };
    try {
      data = JSON.parse(Deno.readTextFileSync(this.#path));
      if (!data.tickets || !data.sessions || !data.cursors) {
        throw new Error("Connector state requires an explicit fresh-state cutover");
      }
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
    this.#data = data;
  }
  #save() {
    Deno.mkdirSync(join(this.directory, ".agc"), { recursive: true, mode: 0o700 });
    const next = this.#path + ".next";
    Deno.writeTextFileSync(
      next,
      JSON.stringify({
        ...this.#data,
        sessions: Object.fromEntries(Object.entries(this.#data.sessions).filter(([, value]) => value.retain)),
        tickets: Object.fromEntries(Object.entries(this.#data.tickets).filter(([, value]) => value.retain)),
        deliveries: Object.fromEntries(Object.entries(this.#data.deliveries).filter(([, value]) => value.retain)),
      }),
      { mode: 0o600 },
    );
    {
      using file = Deno.openSync(next, { write: true });
      file.syncSync();
    }
    Deno.renameSync(next, this.#path);
    if (Deno.build.os !== "windows") {
      using directory = Deno.openSync(join(this.directory, ".agc"), { read: true });
      directory.syncSync();
    }
  }
  session(context: InvocationContext, value?: Selection) {
    const key = JSON.stringify([context.application, context.policy, context.member, context.channel]);
    if (value !== undefined) {
      this.#data.sessions[key] = value;
      this.#save();
    }
    return this.#data.sessions[key];
  }
  issue(
    definition: Deployment,
    context: InvocationContext,
    profile: string,
    request: string,
    retain: boolean,
    signature: string,
  ) {
    const existing = Object.entries(this.#data.tickets).find(([, value]) =>
      value.request === request && value.profile === profile
    );
    if (existing) {
      if (existing[1].signature !== signature || JSON.stringify(existing[1].context) !== JSON.stringify(context)) {
        throw new Error("Transport request reused with different input");
      }
      return { id: existing[0], route: existing[1] };
    }
    const id = crypto.randomUUID();
    const route: RouteTicket = {
      context,
      profile,
      request,
      retain,
      signature,
      deployment: definition.deployment,
      expires: definition.limits.grant_lifetime_ms ? Date.now() + definition.limits.grant_lifetime_ms : null,
      state: this.session(context)?.state,
    };
    this.#data.tickets[id] = route;
    this.#save();
    return { id, route };
  }
  ticket(id: string) {
    return this.#data.tickets[id];
  }
  admitted(id: string, value: { work?: unknown; state?: unknown }) {
    const route = this.ticket(id);
    route.admission = value;
    if (value.work !== undefined || value.state !== undefined) {
      const previous = this.session(route.context);
      this.session(route.context, {
        state: value.state ?? previous?.state,
        work: value.work ?? previous?.work,
        ticket: id,
        retain: route.retain,
      });
    }
    this.#save();
  }
  observations() {
    return this.#data.cursors;
  }
  cursor(key: string) {
    return this.#data.positions[key];
  }
  advance(key: string, value: string) {
    const previous = this.#data.positions[key];
    if (!previous || BigInt(value) > BigInt(previous)) {
      this.#data.positions[key] = value;
      this.#save();
    }
  }
  thread(key: string, id?: string): string | undefined {
    key = `thread:${key}`;
    const previous = this.#data.positions[key];
    if (!id && previous === "attempted") {
      throw new AgentError(
        "ThreadUncertain",
        "Thread creation was attempted without a receipt; inspect before repeating",
      );
    }
    if (!id && previous) return previous;
    this.#data.positions[key] = id ?? "attempted";
    this.#save();
  }
  stage(
    event: { stream: string; cursor: string; context?: string | null; retain: boolean; work: unknown; state?: unknown },
    messages: readonly Delivery[],
  ) {
    const route = event.context ? this.ticket(event.context) : undefined;
    if (event.context && !route) throw new Error("Output has an unknown routing ticket");
    if (route) {
      for (const message of messages) {
        const previous = this.#data.deliveries[message.key];
        const receipt: Receipt = {
          ...message,
          ticket: event.context!,
          channel: route.context.channel,
          retain: event.retain && route.retain,
        };
        if (previous) {
          if (
            previous.content !== receipt.content || previous.ticket !== receipt.ticket ||
            previous.channel !== receipt.channel || previous.reply !== receipt.reply ||
            JSON.stringify(previous.file) !== JSON.stringify(receipt.file)
          ) throw new Error("Output identity reused with different content");
          continue;
        }
        if (
          this.maximum &&
          Object.values(this.#data.deliveries).filter((item) => item.ticket === event.context).length >= this.maximum
        ) throw new Error("Output message limit exhausted");
        this.#data.deliveries[message.key] = receipt;
      }
      const selected = this.session(route.context);
      if (
        selected?.ticket === event.context && event.state !== undefined &&
        JSON.stringify(route.admission?.work) === JSON.stringify(event.work)
      ) {
        this.#data
          .sessions[
            JSON.stringify([
              route.context.application,
              route.context.policy,
              route.context.member,
              route.context.channel,
            ])
          ] = { ...selected, state: event.state };
      }
    }
    if (event.retain && (!route || route.retain)) this.#data.cursors[event.stream] = event.cursor;
    this.#save();
  }
  provenance(messages: readonly string[]) {
    return new Set(
      Object.values(this.#data.deliveries).filter((item) => item.message && messages.includes(item.message)).map((
        item,
      ) => item.message!),
    );
  }
  incident(request: string) {
    return [
      ...(this.#data.incidents[request] ?? []),
      ...Object.values(this.#data.deliveries)
        .filter((item) =>
          this.ticket(item.ticket)?.request === request && (item.error || item.attempted && !item.message)
        ).map((item) => ({
          source: "connector",
          id: item.key,
          kind: "delivery",
          created_at: item.attempted ?? "",
          data: item.error ??
            { code: "DeliveryOutcomeUnknown", message: "Delivery was attempted without a receipt; it was not resent." },
        })),
    ];
  }
  record(request: string, error: unknown) {
    const value = diagnostic(error);
    (this.#data.incidents[request] ??= []).push({
      source: "connector",
      id: request,
      kind: "diagnostic",
      created_at: new Date().toISOString(),
      data: value,
    });
    this.#save();
    return value;
  }
  async flush(api: API, authorize: (ticket: RouteTicket) => Promise<void>) {
    const channels = new Set(
      Object.values(this.#data.deliveries).filter((item) => !item.attempted && !item.error).map((item) => item.channel),
    );
    await Promise.all([...channels].map((channel) => {
      let active = this.#channels.get(channel);
      if (!active) {
        active = (async () => {
          for (const record of Object.values(this.#data.deliveries)) {
            if (record.channel !== channel || record.attempted || record.error) continue;
            try {
              this.signal.throwIfAborted();
              await authorize(this.ticket(record.ticket));
              record.attempted = new Date().toISOString();
              this.#save();
              const referenced = record.reply ? this.#data.deliveries[record.reply] : undefined;
              record.message = (await api.channels.createMessage(channel, {
                content: record.content,
                message_reference: referenced?.message && referenced.channel === channel
                  ? { message_id: referenced.message, fail_if_not_exists: false }
                  : undefined,
                files: record.file
                  ? [{
                    name: record.file.name,
                    data: new TextEncoder().encode(record.file.text),
                    contentType: "application/json",
                  }]
                  : undefined,
                allowed_mentions: { parse: [] as AllowedMentionsTypes[], replied_user: false },
              }, { signal: this.signal })).id;
            } catch (error) {
              record.error = diagnostic(error);
            }
            this.#save();
          }
        })().finally(() => this.#channels.delete(channel));
        this.#channels.set(channel, active);
      }
      return active;
    }));
  }
}
