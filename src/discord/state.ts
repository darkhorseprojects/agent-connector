import { join } from "node:path";
import { AllowedMentionsTypes } from "discord-api-types/v10";
import type { API } from "@discordjs/core/http-only";
import { AgentError, type Diagnostic, diagnostic } from "../runtime/agent.ts";
import type { InvocationContext } from "../config.ts";

export type Owner = {
  handle: string;
  store: string;
  request: string;
  context: InvocationContext;
};
export type Delivery = {
  key: string;
  content: string;
  mentions?: boolean;
  reply?: string;
  file?: { name: string; text: string };
};
type Head = {
  point?: number;
  memory_range?: { start: number; end: number };
  store?: string;
  request?: string;
};
type Receipt = Delivery & {
  owner: Owner;
  channel: string;
  persistent: boolean;
  attempted?: string;
  message?: string;
  error?: Diagnostic;
};
type Incident = { source: string; id: string; kind: string; created_at: string; data: Diagnostic };

export class DiscordState {
  readonly #path: string;
  readonly #positions: Record<string, string>;
  readonly #temporary: Record<string, string> = {};
  readonly #deliveries: Map<string, Receipt>;
  readonly #channels = new Map<string, Promise<void>>();
  readonly #incidents: Record<string, Incident[]>;

  constructor(readonly directory: string, readonly maximum: number, readonly signal: AbortSignal) {
    this.#path = join(directory, ".agc", "discord.json");
    let source = { positions: {}, deliveries: {}, incidents: {} } as {
      positions: Record<string, string>;
      deliveries: Record<string, Receipt>;
      incidents: Record<string, Incident[]>;
    };
    try {
      source = JSON.parse(Deno.readTextFileSync(this.#path));
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
      try {
        Deno.statSync(join(directory, ".agc", "requests.db"));
        throw new Error("Export retained Discord positions and receipts before replacing the old Connector ledger");
      } catch (legacy) {
        if (!(legacy instanceof Deno.errors.NotFound)) throw legacy;
      }
    }
    this.#positions = source.positions;
    this.#deliveries = new Map(Object.entries(source.deliveries));
    this.#incidents = source.incidents;
  }

  #save() {
    const directory = join(this.directory, ".agc");
    Deno.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const next = this.#path + ".next";
    Deno.writeTextFileSync(
      next,
      JSON.stringify({
        positions: this.#positions,
        deliveries: Object.fromEntries([...this.#deliveries].filter(([, value]) => value.persistent)),
        incidents: this.#incidents,
      }),
      { mode: 0o600 },
    );
    Deno.renameSync(next, this.#path);
  }

  cursor(key: string, persistent: boolean): string | undefined {
    return (persistent ? this.#positions : this.#temporary)[key];
  }

  head(context: InvocationContext, persistent: boolean, value?: Head): Head | undefined {
    const key = `head:${JSON.stringify([context.application, context.policy, context.member, context.channel])}`;
    const positions = persistent ? this.#positions : this.#temporary;
    if (value !== undefined) {
      positions[key] = JSON.stringify(value);
      if (persistent) this.#save();
    }
    return positions[key] ? JSON.parse(positions[key]) : undefined;
  }

  advance(key: string, value: string, persistent: boolean) {
    const positions = persistent ? this.#positions : this.#temporary;
    const previous = positions[key];
    if (!previous || BigInt(value) > BigInt(previous)) {
      positions[key] = value;
      if (persistent) this.#save();
    }
  }

  thread(key: string, persistent: boolean, id?: string): string | undefined {
    const positions = persistent ? this.#positions : this.#temporary;
    key = `thread:${key}`;
    const previous = positions[key];
    if (!id && previous === "attempted") {
      throw new AgentError(
        "ThreadUncertain",
        "Thread creation was attempted without a receipt; inspect before repeating",
      );
    }
    if (!id && previous) return previous;
    positions[key] = id ?? "attempted";
    if (persistent) this.#save();
  }

  observations(handle: string) {
    const prefix = `observe:${handle}:`;
    return Object.fromEntries(
      Object.entries(this.#positions).filter(([key]) => key.startsWith(prefix))
        .map(([key, value]) => [key.slice(prefix.length), Number(value)]),
    );
  }

  stage(
    owner: Owner,
    channel: string,
    messages: readonly Delivery[],
    persistent: boolean,
    sequence?: number,
    advanceHead = false,
  ) {
    for (const message of messages) {
      const previous = this.#deliveries.get(message.key);
      if (previous) {
        if (
          previous.content !== message.content || previous.reply !== message.reply ||
          JSON.stringify(previous.file) !== JSON.stringify(message.file) || previous.channel !== channel ||
          previous.owner.handle !== owner.handle || previous.owner.store !== owner.store ||
          previous.owner.request !== owner.request
        ) {
          throw new Error("Delivery identity reused with different content");
        }
        continue;
      }
      if (
        this.maximum &&
        [...this.#deliveries.values()].filter((item) => item.owner.request === owner.request).length >= this.maximum
      ) {
        throw new Error("Output message limit exhausted");
      }
      this.#deliveries.set(message.key, { ...message, owner, channel, persistent });
    }
    if (advanceHead && sequence !== undefined) {
      const head = this.head(owner.context, persistent);
      if (head?.request === owner.request && sequence > (head.point ?? 0)) {
        const { application, policy, member, channel } = owner.context;
        (persistent ? this.#positions : this.#temporary)[
          `head:${JSON.stringify([application, policy, member, channel])}`
        ] = JSON.stringify({ ...head, point: sequence, store: owner.store });
      }
    }
    if (persistent) {
      const key = `observe:${owner.handle}:${owner.store}`;
      if (sequence !== undefined && sequence > Number(this.#positions[key] ?? 0)) {
        this.#positions[key] = String(sequence);
      }
      this.#save();
    }
  }

  provenance(messages: readonly string[]) {
    return new Set(
      [...this.#deliveries.values()].filter((item) => item.message && messages.includes(item.message))
        .map((item) => item.message!),
    );
  }

  incident(request: string) {
    return [
      ...(this.#incidents[request] ?? []),
      ...[...this.#deliveries.values()].filter((item) => item.owner.request === request && item.error)
        .map((item) => ({
          source: "connector",
          id: item.key,
          kind: "delivery",
          created_at: item.attempted ?? "",
          data: item.error!,
        })),
    ];
  }

  record(request: string, error: unknown, persistent: boolean) {
    const value = diagnostic(error);
    if (persistent) {
      (this.#incidents[request] ??= []).push({
        source: "connector",
        id: request,
        kind: "diagnostic",
        created_at: new Date().toISOString(),
        data: value,
      });
      this.#save();
    }
    return value;
  }

  async flush(api: API, authorize: (owner: Owner) => Promise<unknown>) {
    const channels = new Set(
      [...this.#deliveries.values()].filter((item) => !item.attempted && !item.error).map((item) => item.channel),
    );
    await Promise.all([...channels].map((channel) => {
      let active = this.#channels.get(channel);
      if (!active) {
        active = (async () => {
          for (const record of this.#deliveries.values()) {
            if (record.channel !== channel || record.attempted || record.error) continue;
            try {
              this.signal.throwIfAborted();
              await authorize(record.owner);
              record.attempted = new Date().toISOString();
              if (record.persistent) this.#save();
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
                    contentType: "application/json",
                  }]
                  : undefined,
                allowed_mentions: { parse: record.mentions ? [AllowedMentionsTypes.User] : [], replied_user: false },
              }, { signal: this.signal })).id;
            } catch (error) {
              record.error = diagnostic(error);
            }
            if (record.persistent) this.#save();
          }
        })().finally(() => this.#channels.delete(channel));
        this.#channels.set(channel, active);
      }
      return active;
    }));
  }
}
