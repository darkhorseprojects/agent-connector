import { DatabaseSync, type SQLTagStore } from "node:sqlite";
import { AllowedMentionsTypes } from "discord-api-types/v10";
import type { API } from "@discordjs/core/http-only";
import { dirname, join } from "node:path";
import { Admission, AgentError, type Diagnostic, diagnostic, Outcome } from "./agent.ts";
import { type InvocationContext, type Overrides, type parseConfig } from "./config.ts";
import { selectPolicy } from "./route.ts";
import { render } from "./discord/renderer.ts";

export type Facts = Partial<{
  preparation_started: Record<string, never>;
  invocation_attempted: Record<string, never>;
  application_accepted: { task: number; store: string };
  abort_requested: { replacement?: string; member?: string };
  cancelled: { script?: number | null; state?: "cancelled" | "completed" };
  delivered: Record<string, never>;
  observation_detached: Record<string, never>;
  observation_lost: Record<string, never>;
  failure: { stage?: string; code?: string };
  thread_attempt: Record<string, never>;
  thread_ready: { channel: string };
  diagnostic: Diagnostic & { level: string };
  outcome: unknown;
}>;
export type Request = {
  facts: Facts;
  id: string;
  deployment: string;
  grantExpiresAt: number | null;
  context: InvocationContext;
  input: string;
  persistent: boolean;
  overrides: Overrides;
  source: {
    view: "agent" | "user";
    preferences?: Record<string, unknown>;
    replace: boolean;
    createThread: boolean;
  };
};
export type Delivery = {
  content: string;
  key: string;
  persistent?: boolean;
  mentions?: boolean;
  presentation?: {
    agent: string;
    request: string;
    script: number | null;
    call: string | null;
    kind: string;
    event: number;
    sequence?: number;
  };
};

export class Store extends EventTarget {
  readonly #sql: SQLTagStore;
  readonly #delivering = new Set<string>();
  constructor(public config: ReturnType<typeof parseConfig>, readonly persistent: boolean) {
    super();
    const path = Store.#path(config.directory);
    if (persistent) Deno.mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const db = new DatabaseSync(persistent ? path : ":memory:");
    this.#sql = db.createTagStore();
    try {
      if (persistent && Deno.build.os !== "windows") Deno.chmodSync(path, 0o600);
      db.exec("PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON; PRAGMA temp_store=MEMORY");
      if (persistent) {
        db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL");
      } else {
        db.exec(`PRAGMA max_page_count=${Math.ceil(config.limits.rpc_bytes * config.limits.pending_requests / 4096)}`);
      }
      if (this.#sql.get`SELECT name FROM sqlite_schema WHERE name='request_events'`) {
        throw new Error("incompatible Connector ledger; initialize fresh Connector state");
      }
      db.exec(`
        CREATE TABLE IF NOT EXISTS requests(
          id TEXT PRIMARY KEY,input_key TEXT NOT NULL UNIQUE,
          admission TEXT NOT NULL CHECK(json_valid(admission)),
          input TEXT NOT NULL CHECK(json_valid(input)),
          facts TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(facts)),
          created_at TEXT NOT NULL DEFAULT(strftime('%Y-%m-%dT%H:%M:%fZ','now'))
        ) STRICT;
        CREATE TABLE IF NOT EXISTS deliveries(
          request TEXT NOT NULL REFERENCES requests(id),key TEXT NOT NULL,
          data TEXT NOT NULL CHECK(json_valid(data)),attempted_at INTEGER,message TEXT,
          error TEXT CHECK(error IS NULL OR json_valid(error)),PRIMARY KEY(request,key)
        ) STRICT;
        CREATE UNIQUE INDEX IF NOT EXISTS delivery_message ON deliveries(message) WHERE message IS NOT NULL;
        CREATE TABLE IF NOT EXISTS cursors(source TEXT PRIMARY KEY,value TEXT NOT NULL) STRICT;
        CREATE TEMP VIEW pending AS SELECT rowid position,* FROM requests
          WHERE (json_extract(admission,'$.persistent')=1 OR json_extract(admission,'$.context.caller') IS NULL)
          AND ((json_type(facts,'$.abort_requested') IS NOT NULL AND json_type(facts,'$.cancelled') IS NULL)
            OR (json_type(facts,'$.cancelled') IS NULL AND json_type(facts,'$.delivered') IS NULL
              AND json_type(facts,'$.failure') IS NULL AND json_type(facts,'$.observation_lost') IS NULL));
        PRAGMA user_version=1;
      `);
    } catch (error) {
      db.close();
      throw error;
    }
  }

  static #path(directory: string): string {
    return join(directory, ".agc", "requests.db");
  }

  static incident(directory: string, id: string, all: boolean) {
    using db = new DatabaseSync(Store.#path(directory), { readOnly: true });
    const sql = db.createTagStore();
    const request = sql.get`SELECT admission FROM requests WHERE id=${id}`;
    if (!request) throw new Error("incident is not retained in this deployment");
    return {
      admission: JSON.parse(request.admission as string) as Pick<Request, "context" | "persistent">,
      records: sql.all`SELECT r.id,j.key kind,json_extract(j.value,'$.at') created_at,j.value data
        FROM requests r,json_each(r.facts) j WHERE r.id=${id} AND (${Number(all)} OR j.key IN ('failure','diagnostic'))
        UNION ALL SELECT key,'delivery',json_extract(error,'$.at'),error FROM deliveries
        WHERE request=${id} AND error IS NOT NULL`.map(({ id, kind, created_at, data }) => ({
        source: "connector",
        id,
        kind,
        created_at,
        data: JSON.parse(data as string),
      })),
    };
  }

  [Symbol.dispose](): void {
    this.#sql.db.close();
  }

  admit(
    { id = crypto.randomUUID(), context, input, source, overrides = {} }: {
      id?: string;
      context: InvocationContext;
      input: Record<string, unknown>;
      source: Request["source"];
      overrides?: Overrides;
    },
    key: string,
    other?: Store,
  ): string {
    const persistent = this.persistent;
    if ((input.persist !== false) !== persistent) throw new Error("Request persistence differs from its owner");
    const snapshot = {
      context,
      source,
      overrides,
      persistent,
      deployment: this.config.agents[context.policy].deployment,
      grantExpiresAt: this.config.limits.grant_lifetime_ms ? Date.now() + this.config.limits.grant_lifetime_ms : null,
    };
    const bytes = JSON.stringify({
      ...input,
      persist: persistent,
      request: id,
      author: context.member,
      at: input.at ?? new Date().toISOString(),
    });
    this.#sql.db.exec("BEGIN IMMEDIATE");
    try {
      const previous = this.#sql.get`SELECT id FROM requests WHERE input_key=${key}`;
      if (previous) {
        id = previous.id as string;
      } else {
        if (this.pending + (other?.pending ?? 0) >= this.config.limits.pending_requests) {
          throw new Error("Queue capacity exceeded; request rejected");
        }
        this.#sql.run`INSERT INTO requests(id,input_key,admission,input)
          VALUES(${id},${key},${JSON.stringify(snapshot)},${bytes})`;
      }
      this.#sql.db.exec("COMMIT");
    } catch (error) {
      this.#sql.db.exec("ROLLBACK");
      throw error;
    }
    if (source.replace) {
      const owners = other ? [this, other] : [this];
      const latest = owners.reduce((latest, owner) => {
        const candidate = owner.latest(context);
        return candidate && BigInt(candidate.message) > BigInt(latest.message) ? candidate : latest;
      }, { id, message: context.message });
      if (latest.id !== id) this.event(id, "abort_requested", { replacement: latest.id });
      else {
        for (const owner of owners) {
          for (const previous of owner.open(context)) {
            if (
              previous.id !== id && !previous.facts.abort_requested && previous.source.view === "agent" &&
              (previous.source.replace || previous.facts.preparation_started) &&
              BigInt(previous.context.message) < BigInt(context.message)
            ) {
              owner.event(previous.id, "abort_requested", { replacement: id });
            }
          }
        }
      }
    }
    return id;
  }

  get pending(): number {
    return Number(this.#sql.get`SELECT count(*) n FROM pending`!.n);
  }

  authorize(id: string, active = true, current = this.config): Request {
    const request = this.request(id);
    if (
      !request ||
      !request.facts.abort_requested && request.grantExpiresAt !== null && request.grantExpiresAt <= Date.now() ||
      active && (!request.facts.invocation_attempted || request.facts.abort_requested ||
          request.facts.cancelled || request.facts.failure)
    ) throw new Error("Request authority expired or revoked");
    const policy = current.agents[request.context.policy];
    const context = this.context(request);
    if (
      !policy || policy.deployment !== request.deployment ||
      selectPolicy(current, context).policy !== request.context.policy ||
      request.source.view === "user" && !request.facts.abort_requested && !policy.user?.members.includes(context.member)
    ) throw new Error("Request authority changed");
    return { ...request, context };
  }

  event<K extends keyof Facts>(
    request: string,
    kind: K,
    data?: NonNullable<Facts[K]>,
    payload?: Partial<Diagnostic>,
  ): void {
    const value = JSON.stringify({ ...data, ...payload, at: new Date().toISOString() });
    const result = this.#sql
      .run`UPDATE requests SET facts=json_set(
        CASE WHEN ${kind}='abort_requested' AND json_extract(facts,'$.failure.stage')='request.abort'
          THEN json_remove(facts,'$.failure') ELSE facts END,${`$.${kind}`},json(${value})) WHERE id=${request}`;
    if (!result.changes) throw new Error("Request unavailable");
  }

  last<T>(request: string, kind: keyof Facts): T | undefined {
    const row = this.#sql.get`SELECT facts -> ${`$.${kind}`} value FROM requests WHERE id=${request}`;
    return row?.value == null ? undefined : JSON.parse(row.value as string);
  }

  sequence(request: string): number {
    return Number(this.cursor(`observe:${request}`) ?? 0);
  }

  receipt(request: string, operation: string): { state: "done"; value: { id: string } } | { state: "unknown" } {
    const row = this.#sql.get`SELECT message FROM deliveries WHERE request=${request} AND key=${`import:${operation}`}`;
    return row?.message ? { state: "done", value: { id: row.message as string } } : { state: "unknown" };
  }

  owns(request: string, message: string): boolean {
    return !!this.#sql.get`SELECT key FROM deliveries WHERE request=${request} AND message=${message}`;
  }

  outcome(request: string, value: unknown) {
    const outcome = Outcome.parse(value);
    const accepted = this.last<NonNullable<Facts["application_accepted"]>>(request, "application_accepted");
    if (!accepted || accepted.task !== outcome.script || accepted.store !== outcome.store) {
      throw new AgentError("InvalidOutcome", "Execution outcome does not match admission");
    }
    return outcome;
  }

  present(request: string, value: unknown, publish = true) {
    if (value && typeof value === "object" && "type" in value && value.type === "admission") {
      const receipt = Admission.parse(value);
      const accepted = this.last<NonNullable<Facts["application_accepted"]>>(request, "application_accepted");
      if (
        receipt.request !== request || receipt.persist !== this.persistent ||
        accepted && (accepted.task !== receipt.script || accepted.store !== receipt.store)
      ) throw new AgentError("InvalidAdmission", "Execution admission changed");
      if (!accepted) this.event(request, "application_accepted", { task: receipt.script, store: receipt.store });
      return;
    }
    if (value && typeof value === "object" && "type" in value && value.type === "outcome") {
      const outcome = this.outcome(request, value);
      if (!this.persistent) this.event(request, "outcome", outcome);
      return outcome;
    }
    if (!publish) return;
    const { frame, messages } = render(value);
    const current = this.request(request);
    const accepted = current?.facts.application_accepted;
    if (!accepted || frame.request !== request || accepted.store !== frame.store || accepted.task !== frame.root) {
      throw new AgentError("InvalidPresentation", "Execution identity changed");
    }
    this.#sql.db.exec("BEGIN IMMEDIATE");
    try {
      this.stage(request, messages, this.context(current!).channel);
      this.advance(`observe:${request}`, String(frame.sequence));
      this.#sql.db.exec("COMMIT");
    } catch (error) {
      this.#sql.db.exec("ROLLBACK");
      throw error;
    }
    return frame;
  }

  stage(request: string, messages: readonly Delivery[], channel: string): void {
    if (!this.#sql.get`SELECT id FROM requests WHERE id=${request}`) throw new Error("Request unavailable");
    let staged = false;
    for (const message of messages) {
      if (message.persistent !== undefined && message.persistent !== this.persistent) {
        throw new Error("Presentation persistence differs from its owner");
      }
      const data = JSON.stringify({ ...message, channel });
      const previous = this.#sql.get`SELECT data FROM deliveries WHERE request=${request} AND key=${message.key}`;
      if (previous) {
        if (previous.data !== data) throw new Error("Delivery key reused with different data");
        continue;
      }
      const maximum = this.config.limits.output_messages;
      if (maximum && Number(this.#sql.get`SELECT count(*) n FROM deliveries WHERE request=${request}`!.n) >= maximum) {
        throw new Error("Output message limit exhausted");
      }
      this.#sql.run`INSERT INTO deliveries(request,key,data) VALUES(${request},${message.key},${data})`;
      staged = true;
    }
    if (staged) queueMicrotask(() => this.dispatchEvent(new Event("delivery")));
  }

  async deliver(
    request: string,
    messages: readonly Delivery[],
    channel: string,
    api: API,
    signal?: AbortSignal,
  ): Promise<string[]> {
    this.#sql.db.exec("BEGIN IMMEDIATE");
    try {
      this.stage(request, messages, channel);
      this.#sql.db.exec("COMMIT");
    } catch (error) {
      this.#sql.db.exec("ROLLBACK");
      throw error;
    }
    const receipts: string[] = [];
    for (const message of messages) {
      const sent = this.#sql.get`SELECT message,data FROM deliveries WHERE request=${request} AND key=${message.key}`;
      if (sent?.message) {
        receipts.push(sent.message as string);
        continue;
      }
      signal?.throwIfAborted();
      try {
        const authority = this.authorize(request, false);
        if (authority.facts.abort_requested || authority.facts.cancelled) {
          throw new AgentError("DeliveryRevoked", "Delivery authority revoked");
        }
        const payload = JSON.parse(sent!.data as string);
        const content = payload.content;
        const row = this.#sql.get`UPDATE deliveries SET attempted_at=${Date.now()}
          WHERE request=${request} AND key=${message.key} AND attempted_at IS NULL RETURNING key`;
        if (!row) throw new Error(`Ambiguous delivery ${message.key}; inspect before repeating`);
        const receipt = await api.channels.createMessage(payload.channel, {
          content,
          allowed_mentions: { parse: payload.mentions ? [AllowedMentionsTypes.User] : [], replied_user: false },
        }, { signal });
        this.#sql.run`UPDATE deliveries SET message=${receipt.id} WHERE request=${request} AND key=${message.key}`;
        receipts.push(receipt.id);
      } catch (error) {
        const failure = diagnostic(error);
        this.#sql.run`UPDATE deliveries SET error=${JSON.stringify({ ...failure, at: new Date().toISOString() })}
          WHERE request=${request} AND key=${message.key}`;
        throw error;
      }
    }
    return receipts;
  }

  async flush(api: API): Promise<void> {
    const channels = this.#sql.all`SELECT DISTINCT json_extract(data,'$.channel') channel
      FROM deliveries WHERE attempted_at IS NULL AND error IS NULL`;
    await Promise.all(channels.map(async (row) => {
      const channel = row.channel as string;
      if (this.#delivering.has(channel)) return;
      this.#delivering.add(channel);
      try {
        while (true) {
          const next = this.#sql.get`SELECT request,data FROM deliveries
            WHERE attempted_at IS NULL AND error IS NULL AND json_extract(data,'$.channel')=${channel}
            ORDER BY rowid LIMIT 1`;
          if (!next) break;
          const message = JSON.parse(next.data as string);
          try {
            await this.deliver(next.request as string, [message], channel, api);
          } catch (error) {
            if (!(error instanceof AgentError && error.code === "DeliveryRevoked")) console.error(error);
          }
        }
      } finally {
        this.#delivering.delete(channel);
      }
    }));
  }

  request(id: string): Request | undefined {
    return this.#requests(this.#sql.all`SELECT id,admission,input,facts FROM requests WHERE id=${id}`)[0];
  }

  #requests(rows: Record<string, unknown>[]): Request[] {
    return rows.map((row) => ({
      ...JSON.parse(row.admission as string),
      id: row.id as string,
      input: row.input as string,
      facts: JSON.parse(row.facts as string),
    }));
  }

  context(request: Request): InvocationContext {
    return {
      ...request.context,
      channel: request.facts.thread_ready?.channel ?? request.context.channel,
      parent: request.source.createThread ? request.context.channel : request.context.parent,
    };
  }

  prepare(id: string): void {
    this.#sql.run`UPDATE requests SET facts=json_set(facts,'$.preparation_started',json('{}'))
      WHERE id=${id} AND json_type(facts,'$.preparation_started') IS NULL`;
  }

  latest(
    context: Pick<InvocationContext, "policy" | "member" | "channel">,
  ): { id: string; message: string } | undefined {
    const row = this.#sql.get`SELECT id,json_extract(admission,'$.context.message') message FROM requests
      WHERE json_extract(admission,'$.source.replace')=1
        AND json_extract(admission,'$.context.policy')=${context.policy}
        AND json_extract(admission,'$.context.member')=${context.member}
        AND (json_extract(admission,'$.context.channel')=${context.channel}
          OR json_extract(facts,'$.thread_ready.channel')=${context.channel})
      ORDER BY length(json_extract(admission,'$.context.message')) DESC,
        json_extract(admission,'$.context.message') DESC LIMIT 1`;
    return row ? { id: row.id as string, message: row.message as string } : undefined;
  }

  open(
    context?: Pick<InvocationContext, "policy" | "member" | "channel">,
  ): (Request & { abort: boolean; observationKey: string })[] {
    return this.#requests(this.#sql.all`SELECT id,admission,input,facts FROM pending
      WHERE ${context?.policy ?? null} IS NULL OR (
        json_extract(admission,'$.context.policy')=${context?.policy ?? null}
        AND json_extract(admission,'$.context.member')=${context?.member ?? null}
        AND (json_extract(admission,'$.context.channel')=${context?.channel ?? null}
          OR json_extract(facts,'$.thread_ready.channel')=${context?.channel ?? null}))
      ORDER BY position`).map((request) => ({
      ...request,
      abort: !!request.facts.abort_requested,
      observationKey: request.id + (request.facts.abort_requested ? ":abort" : ""),
    }));
  }

  provenance(messages: readonly string[], peers: readonly string[] = []): Map<string, Record<string, unknown>> {
    const result = new Map<string, Record<string, unknown>>();
    if (!messages.length) return result;
    for (const directory of [this.config.directory, ...peers]) {
      const path = Store.#path(directory);
      if (directory !== this.config.directory) {
        try {
          Deno.statSync(path);
        } catch (error) {
          if (error instanceof Deno.errors.NotFound) continue;
          throw error;
        }
      }
      using peer = directory === this.config.directory ? null : new DatabaseSync(path, { readOnly: true });
      const sql = peer?.createTagStore() ?? this.#sql;
      for (
        const row of sql.all`SELECT message,json_extract(data,'$.presentation') presentation FROM deliveries
        WHERE message IN (SELECT value FROM json_each(${JSON.stringify(messages)}))`
      ) {
        result.set(
          row.message as string,
          row.presentation ? JSON.parse(row.presentation as string) : { kind: "capability", agent: directory },
        );
      }
    }
    return result;
  }

  known(messages: string[], context: InvocationContext): Set<string> {
    const known = this.#sql.all`SELECT message FROM deliveries WHERE message IN (SELECT value FROM json_each(${
      JSON.stringify(messages)
    }))`;
    for (
      const row of this.#sql.all`SELECT admission FROM requests
      WHERE json_extract(admission,'$.context.message') IN (SELECT value FROM json_each(${JSON.stringify(messages)}))`
    ) {
      const request = JSON.parse(row.admission as string);
      if (
        !request.persistent ||
        request.context.policy === context.policy && request.context.member === context.member &&
          request.context.channel === context.channel
      ) {
        known.push({ message: request.context.message });
      }
    }
    return new Set(known.map((row) => row.message as string));
  }

  unattached(request: string): Request[] {
    return this.#requests(this.#sql.all`SELECT id,admission,input,facts FROM requests
      WHERE json_extract(facts,'$.abort_requested.replacement')=${request}
        AND json_extract(admission,'$.persistent')=1 AND json_type(facts,'$.application_accepted') IS NULL`);
  }

  cursor(source: string): string | undefined {
    return this.#sql.get`SELECT value FROM cursors WHERE source=${source}`?.value as string | undefined;
  }

  advance(source: string, value: string): void {
    this.#sql
      .run`INSERT INTO cursors(source,value) VALUES(${source},${value}) ON CONFLICT(source) DO UPDATE SET value=excluded.value
      WHERE length(excluded.value)>length(cursors.value) OR length(excluded.value)=length(cursors.value) AND excluded.value>cursors.value`;
  }
}
