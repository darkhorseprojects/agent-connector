import { DatabaseSync } from "node:sqlite";
import { AgentError, type Diagnostic } from "@darkhorseprojects/portable-agents";
import type { API } from "@discordjs/core/http-only";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import type { ConnectorConfig, InvocationContext, Overrides } from "./config.ts";
import { render } from "./discord/renderer.ts";

export type CapabilityContext = InvocationContext & { parent?: string; messageChannel?: string };
type Incident = { stage?: string; branch?: number; code?: string; retryAt?: number };
type Facts = Partial<{
  preparation_started: Record<string, never>;
  invocation_attempted: Record<string, never>;
  application_accepted: { run: number; branch: number };
  abort_requested: { replacement?: string; member?: string };
  cancelled: { run?: number; state?: "cancelled" | "completed" };
  delivered: Record<string, never>;
  failure: Incident;
  thread_attempt: Record<string, never>;
  thread_ready: { channel: string };
  detached: Incident;
  diagnostic: { code: string; level: string };
  delivery_attempt: { key: string; channel: string; persistent?: boolean };
  delivery_ack: { key: string; message: string };
}>;
export type Authority = {
  request?: string;
  context: CapabilityContext;
  expires: number;
  maximumBytes: number;
  deployment: string;
};
export type Request = {
  facts: Facts;
  id: string;
  deployment: string;
  grantExpiresAt: number;
  context: InvocationContext;
  input: string | null;
  persistent: boolean;
  overrides: Overrides;
  source: {
    command: boolean;
    view: "agent" | "user";
    preferences?: Record<string, unknown>;
    replace: boolean;
    parent?: string;
    createThread: boolean;
  };
};
export type Delivery = { content: string; key: string; persistent?: boolean };

export class Store {
  readonly #db: DatabaseSync;
  readonly #temporary = new Map<string, string>();

  constructor(readonly config: Pick<ConnectorConfig, "directory" | "limits">) {
    const state = join(config.directory, ".agc");
    Deno.mkdirSync(state, { recursive: true, mode: 0o700 });
    const path = join(state, "requests.db");
    this.#db = new DatabaseSync(path);
    try {
      if (Deno.build.os !== "windows") Deno.chmodSync(path, 0o600);
      this.#db.exec(
        "PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000",
      );
      const version = Number(this.#db.prepare("PRAGMA user_version").get()!.user_version);
      if (![0, 1].includes(version)) {
        throw new Error("incompatible Connector ledger; preserve it and provision a fresh deployment");
      }
      if (version === 0) {
        this.#db.exec("BEGIN IMMEDIATE");
        if (Number(this.#db.prepare("PRAGMA user_version").get()!.user_version) === 0) {
          this.#db.exec(`
      CREATE TABLE requests (
        id TEXT PRIMARY KEY, input_key TEXT NOT NULL UNIQUE,
        admission TEXT NOT NULL CHECK(json_valid(admission)),input TEXT CHECK(input IS NULL OR json_valid(input)),
        persistent INTEGER GENERATED ALWAYS AS (json_extract(admission,'$.persistent')) VIRTUAL NOT NULL CHECK(persistent IN (0,1)),
        context TEXT GENERATED ALWAYS AS (json_extract(admission,'$.context')) VIRTUAL NOT NULL CHECK(json_valid(context)),
        source TEXT GENERATED ALWAYS AS (json_extract(admission,'$.source')) VIRTUAL NOT NULL CHECK(json_valid(source)),
        deployment TEXT GENERATED ALWAYS AS (json_extract(admission,'$.deployment')) VIRTUAL NOT NULL CHECK(json_valid(deployment)),
        grant_expires_at INTEGER GENERATED ALWAYS AS (json_extract(admission,'$.grantExpiresAt')) VIRTUAL NOT NULL,
        facts TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(facts)),
        is_open INTEGER GENERATED ALWAYS AS (json_type(facts,'$.cancelled') IS NULL AND
          (json_type(facts,'$.abort_requested') IS NOT NULL OR
            json_type(facts,'$.delivered') IS NULL AND json_type(facts,'$.failure') IS NULL)) STORED,
        created_at TEXT NOT NULL DEFAULT(strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        CHECK(persistent=1 OR input IS NULL),
        CHECK(persistent=0 OR json_type(input,'$.author') IS 'text' AND json_type(input,'$.at') IS 'text')
      ) STRICT;
      CREATE INDEX requests_open ON requests(is_open);
      CREATE TABLE request_events (
        id INTEGER PRIMARY KEY, request TEXT NOT NULL REFERENCES requests(id),
        kind TEXT NOT NULL,
        data TEXT NOT NULL CHECK(json_valid(data)),
        created_at TEXT NOT NULL DEFAULT(strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      ) STRICT;
      CREATE TRIGGER immutable_events_update BEFORE UPDATE ON request_events BEGIN SELECT raise(ABORT,'immutable request events'); END;
      CREATE TRIGGER immutable_events_delete BEFORE DELETE ON request_events BEGIN SELECT raise(ABORT,'immutable request events'); END;
      CREATE INDEX events_by_request ON request_events(request,kind,id);
      CREATE UNIQUE INDEX delivery_intent ON request_events(request,json_extract(data,'$.key')) WHERE kind='delivery_attempt';
      CREATE UNIQUE INDEX delivery_receipt ON request_events(request,json_extract(data,'$.key')) WHERE kind='delivery_ack';
      CREATE TABLE deliveries (
        id INTEGER PRIMARY KEY REFERENCES request_events(id),channel TEXT NOT NULL,owner TEXT NOT NULL,expires INTEGER NOT NULL,
        state TEXT NOT NULL DEFAULT 'queued' CHECK(state IN ('queued','sending','sent','uncertain'))
      ) STRICT;
      CREATE INDEX delivery_order ON deliveries(channel,state,id);
      CREATE TRIGGER acknowledge_delivery AFTER INSERT ON request_events WHEN new.kind='delivery_ack' BEGIN
        UPDATE deliveries SET state='sent' WHERE id=(SELECT id FROM request_events WHERE request=new.request
          AND kind='delivery_attempt' AND json_extract(data,'$.key')=json_extract(new.data,'$.key'));
      END;
      CREATE TRIGGER project_event AFTER INSERT ON request_events
        WHEN new.kind NOT IN ('delivery_attempt','delivery_ack','diagnostic') BEGIN
        UPDATE requests SET facts=json_set(facts,'$.'||new.kind,json(new.data)) WHERE id=new.request;
      END;
      CREATE VIEW request_rows AS SELECT r.*,r.rowid sequence,
        json_extract(context,'$.policy') policy,json_extract(context,'$.member') member,
        json_extract(context,'$.channel') channel,json_extract(context,'$.message') message,
        coalesce(json_extract(facts,'$.thread_ready.channel'),json_extract(context,'$.channel')) destination,
        json_array(json_extract(context,'$.policy'),json_extract(context,'$.member'),
          coalesce(json_extract(facts,'$.thread_ready.channel'),json_extract(context,'$.channel'))) lane,
        json_extract(source,'$.replace') replacing,json_type(facts,'$.abort_requested') IS NOT NULL abort,
        json_set(admission,'$.id',id,'$.input',input,'$.facts',json(facts)) record FROM requests r;
      CREATE TABLE replacements (
        request TEXT NOT NULL REFERENCES requests(id),previous TEXT NOT NULL REFERENCES requests(id),
        PRIMARY KEY(request,previous),CHECK(request<>previous)
      ) WITHOUT ROWID;
      CREATE TRIGGER immutable_replacements_update BEFORE UPDATE ON replacements BEGIN SELECT raise(ABORT,'immutable replacement'); END;
      CREATE TRIGGER immutable_replacements_delete BEFORE DELETE ON replacements BEGIN SELECT raise(ABORT,'immutable replacement'); END;
      CREATE VIEW superseded AS WITH RECURSIVE edges(request,previous) AS (
        SELECT request,previous FROM replacements UNION
        SELECT e.request,r.previous FROM edges e JOIN replacements r ON r.request=e.previous
      ) SELECT * FROM edges;
      CREATE VIEW replacement_candidates AS SELECT a.id request,p.id previous,p.replacing,
        length(p.message)>length(a.message) OR length(p.message)=length(a.message) AND p.message>a.message newer
        FROM request_rows a JOIN request_rows p ON a.policy=p.policy AND a.member=p.member
          AND (a.channel=p.channel OR a.channel=p.destination) AND a.id<>p.id
        WHERE a.replacing AND p.is_open AND (p.replacing OR json_type(p.facts,'$.preparation_started') IS NOT NULL
          OR json_type(p.facts,'$.thread_attempt') IS NOT NULL OR json_type(p.facts,'$.invocation_attempted') IS NOT NULL);
      CREATE TRIGGER replace_request AFTER INSERT ON requests WHEN json_extract(new.source,'$.replace') BEGIN
        INSERT INTO replacements SELECT previous,request FROM replacement_candidates
          WHERE request=new.id AND replacing AND newer ORDER BY previous LIMIT 1;
        INSERT INTO replacements SELECT request,previous FROM replacement_candidates WHERE request=new.id
          AND NOT EXISTS(SELECT 1 FROM replacements WHERE previous=new.id);
        INSERT INTO request_events(request,kind,data)
          SELECT e.previous,'abort_requested',json_object('replacement',e.request) FROM replacements e JOIN requests r ON r.id=e.previous
          WHERE (e.request=new.id OR e.previous=new.id) AND json_type(r.facts,'$.abort_requested') IS NULL;
      END;
      CREATE VIEW queue AS WITH ranked AS (
        SELECT *,row_number() OVER (PARTITION BY lane ORDER BY replacing DESC,length(message),message,sequence) position
        FROM request_rows WHERE is_open
      ) SELECT r.*,id||iif(abort,':abort','') observation_key,
        coalesce(json_extract(facts,'$.detached.retryAt'),0)<=unixepoch('subsec')*1000 AND
        (abort OR position=1 AND NOT EXISTS(SELECT 1 FROM ranked b WHERE b.lane=r.lane AND b.abort)
          AND NOT EXISTS(SELECT 1 FROM superseded s JOIN requests p ON p.id=s.previous
            WHERE s.request=r.id AND json_type(p.facts,'$.cancelled') IS NULL)) ready FROM ranked r;
      CREATE TABLE cursors(source TEXT PRIMARY KEY,message TEXT NOT NULL) STRICT;
      CREATE TABLE capabilities (
        scope TEXT PRIMARY KEY,request TEXT UNIQUE REFERENCES requests(id),
        authority TEXT CHECK(json_valid(authority)),maximum_bytes INTEGER NOT NULL,
        catalog TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(catalog)),CHECK((request IS NULL)=(authority IS NOT NULL))
      ) STRICT;
      CREATE VIEW authorities AS SELECT c.scope,c.maximum_bytes,
        coalesce(c.authority,json_object('request',r.id,'deployment',r.deployment,'expires',r.grant_expires_at,
          'context',json_patch(r.context,json_object('channel',coalesce(json_extract(r.facts,'$.thread_ready.channel'),json_extract(r.context,'$.channel')),
            'parent',CASE WHEN json_extract(r.source,'$.createThread') THEN json_extract(r.context,'$.channel') ELSE json_extract(r.source,'$.parent') END,
            'messageChannel',CASE WHEN NOT json_extract(r.source,'$.command') THEN json_extract(r.context,'$.channel') END)))) authority
        FROM capabilities c LEFT JOIN requests r ON r.id=c.request
        WHERE coalesce(json_type(r.facts,'$.abort_requested'),json_type(r.facts,'$.cancelled')) IS NULL;
      PRAGMA user_version=1;`);
        }
        this.#db.exec("COMMIT");
      }
      if (!this.#db.prepare("SELECT name FROM sqlite_schema WHERE name='acknowledge_delivery'").get()) {
        throw new Error("incompatible Connector layout; preserve it and provision a fresh deployment");
      }
    } catch (error) {
      this.#db.close();
      throw error;
    }
  }

  close(): void {
    this.#db.close();
  }

  admit(value: Omit<Request, "facts" | "input"> & { input: string }, key: string): string {
    const { id, input, ...snapshot } = value;
    const inserted = this.#db.prepare(`INSERT INTO requests(id,input_key,admission,input)
      SELECT ?,?,?,? WHERE (SELECT count(*) FROM request_rows WHERE is_open
      AND json_type(facts,'$.invocation_attempted') IS NULL
      AND NOT (? AND replacing AND policy=? AND member=? AND channel=?))<?
      ON CONFLICT(input_key) DO NOTHING RETURNING id`)
      .get(
        id,
        key,
        JSON.stringify(snapshot),
        value.persistent ? input : null,
        Number(value.source.replace),
        value.context.policy,
        value.context.member,
        value.context.channel,
        this.config.limits.pending_requests,
      );
    const admitted = inserted?.id ?? this.#db.prepare("SELECT id FROM requests WHERE input_key=?").get(key)?.id;
    if (typeof admitted !== "string") throw new Error("Queue capacity exceeded; request rejected.");
    if (!value.persistent && inserted) this.#temporary.set(admitted, input);
    return admitted;
  }

  grant(request: string | Pick<Authority, "context" | "deployment">) {
    const admitted = typeof request === "string";
    const scope = this.#db.prepare(
      "INSERT INTO capabilities(scope,request,authority,maximum_bytes) VALUES(?,?,?,?) ON CONFLICT(request) DO UPDATE SET request=excluded.request RETURNING scope",
    ).get(
      crypto.getRandomValues(new Uint8Array(32)).toHex(),
      admitted ? request : null,
      admitted ? null : JSON.stringify({ ...request, expires: Date.now() + 2000 }),
      this.config.limits.rpc_bytes,
    )!.scope as string;
    const authority = this.authority(scope);
    return {
      directory: this.config.directory,
      scope,
      maximumBytes: authority.maximumBytes,
      timeoutMs: Math.min(authority.expires - Date.now(), admitted ? this.config.limits.lifetime_ms : 2000),
    };
  }

  authority(scope: string): Authority {
    const row = this.#db.prepare(
      "SELECT json_set(authority,'$.maximumBytes',min(maximum_bytes,?)) authority FROM authorities WHERE scope=? AND json_extract(authority,'$.expires')>?",
    ).get(this.config.limits.rpc_bytes, scope, Date.now());
    if (!row) throw new Error("Capability scope expired or revoked");
    return JSON.parse(row.authority as string);
  }

  catalog(scope: string, modality: string, value?: unknown): unknown {
    if (value !== undefined) {
      this.#db.prepare(
        "UPDATE capabilities SET catalog=json_set(catalog,?,json(?)) WHERE scope=? AND json_type(catalog,?) IS NULL",
      )
        .run(`$.${modality}`, JSON.stringify(value), scope, `$.${modality}`);
    }
    const row = this.#db.prepare("SELECT json_extract(catalog,?) value FROM capabilities WHERE scope=?").get(
      `$.${modality}`,
      scope,
    );
    return row?.value == null ? undefined : JSON.parse(row.value as string);
  }

  revoke(scope: string): void {
    this.#db.prepare("DELETE FROM capabilities WHERE scope=?").run(scope);
  }

  event<K extends keyof Facts>(
    request: string,
    kind: K,
    data?: NonNullable<Facts[K]>,
    payload?: Partial<Diagnostic>,
  ): void {
    const persistent = !(data && "persistent" in data && data.persistent === false) &&
      this.#db.prepare("SELECT persistent FROM requests WHERE id=?").get(request)?.persistent === 1;
    this.#db.prepare("INSERT INTO request_events(request,kind,data) VALUES(?,?,?)").run(
      request,
      kind,
      JSON.stringify(persistent ? { ...data, ...payload } : data ?? {}),
    );
    if (["abort_requested", "delivered", "cancelled", "failure"].includes(kind)) {
      this.#db.prepare(
        "DELETE FROM deliveries WHERE state='queued' AND id IN (SELECT id FROM request_events WHERE request=?)",
      ).run(request);
      if (kind !== "abort_requested") this.#temporary.delete(request);
    }
  }

  last<T>(request: string, kind: string, field?: "key" | "message", value?: string): T | undefined {
    const row = this.#db.prepare(
      "SELECT data FROM request_events WHERE request=? AND kind=?" +
        (field === undefined ? "" : ` AND json_extract(data,'$.${field}')=?`) + " ORDER BY id DESC LIMIT 1",
    )
      .get(request, kind, ...(field === undefined ? [] : [value!]));
    return row && JSON.parse(row.data as string) as T;
  }

  async present(
    request: string,
    values: readonly unknown[],
    channel: string,
    api: API,
    signal: AbortSignal,
    terminal = false,
  ): Promise<void> {
    const messages: Delivery[] = [];
    for (const value of values) {
      const { frame, messages: parts } = render(value, terminal);
      if (frame.type === "start" && frame.root || terminal) {
        const accepted = this.last<{ run: number; branch: number }>(request, "application_accepted");
        if (
          !frame.root || frame.execution !== `${request}/${frame.branch}` || terminal && !accepted ||
          accepted && (accepted.branch !== frame.branch || accepted.run !== frame.run)
        ) {
          throw new AgentError("InvalidPresentation", "root execution changed", undefined, { accepted, frame });
        }
        if (!accepted) this.event(request, "application_accepted", { run: frame.run, branch: frame.branch });
      }
      messages.push(...parts);
    }
    await this.deliver(request, messages, channel, api, signal);
  }

  async deliver(
    request: string,
    messages: readonly Delivery[],
    channel: string,
    api: API,
    signal: AbortSignal,
  ): Promise<string[]> {
    signal.throwIfAborted();
    if (!messages.length) return [];
    const owner = crypto.randomUUID();
    this.#db.exec("BEGIN IMMEDIATE");
    let reservations;
    try {
      reservations = messages.map((message) => {
        const reserved = this.#db.prepare(`INSERT INTO request_events(request,kind,data)
        SELECT id,'delivery_attempt',CASE WHEN persistent=1 AND json_extract(:data,'$.persistent')
          THEN json(:data) ELSE json_remove(:data,'$.content') END FROM requests
        WHERE id=:request AND json_type(facts,'$.abort_requested') IS NULL AND json_type(facts,'$.cancelled') IS NULL
          AND (SELECT count(*) FROM request_events WHERE request=:request AND kind='delivery_attempt')<:maximum
        ON CONFLICT DO NOTHING RETURNING id`).get({
          request,
          maximum: this.config.limits.output_messages,
          data: JSON.stringify({ ...message, channel }),
        });
        if (reserved) {
          this.#db.prepare("INSERT INTO deliveries(id,channel,owner,expires) VALUES(?,?,?,?)")
            .run(reserved.id, channel, owner, Date.now() + this.config.limits.stop_ms);
        }
        const id = reserved?.id ?? this.#db.prepare(
          "SELECT id FROM request_events WHERE request=? AND kind='delivery_attempt' AND json_extract(data,'$.key')=?",
        ).get(request, message.key)?.id;
        if (id === undefined) {
          throw new Error(
            this.last(request, "abort_requested")
              ? "Observation interrupted before delivery"
              : "agent output exceeds configured message limit",
          );
        }
        return { id, message };
      });
      this.#db.exec("COMMIT");
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
    const heartbeat = globalThis.setInterval(() => {
      this.#db.prepare("UPDATE deliveries SET expires=? WHERE owner=? AND state IN ('queued','sending')")
        .run(Date.now() + this.config.limits.stop_ms, owner);
    }, Math.max(1, Math.floor(this.config.limits.stop_ms / 3)));
    try {
      for (const { id, message } of reservations) {
        while (!this.last(request, "delivery_ack", "key", message.key)) {
          signal.throwIfAborted();
          if (this.last(request, "abort_requested")) throw new Error("Observation interrupted before delivery");
          this.#db.prepare("UPDATE deliveries SET state='uncertain' WHERE channel=? AND expires<=? AND state='sending'")
            .run(channel, Date.now());
          this.#db.prepare("UPDATE deliveries SET owner=?,expires=? WHERE id=? AND state='queued' AND expires<=?")
            .run(owner, Date.now() + this.config.limits.stop_ms, id, Date.now());
          if (this.#db.prepare("SELECT id FROM deliveries WHERE id=? AND state='uncertain'").get(id)) {
            throw new Error(`AMBIGUOUS delivery ${message.key}; inspect before resending`);
          }
          if (
            !this.#db.prepare(`UPDATE deliveries SET state='sending' WHERE id=? AND owner=? AND state='queued'
            AND NOT EXISTS(SELECT 1 FROM deliveries d WHERE d.channel=deliveries.channel AND d.id<deliveries.id AND d.state IN ('queued','sending')) RETURNING id`)
              .get(id, owner)
          ) {
            await setTimeout(Math.min(100, this.config.limits.stop_ms), undefined, { signal });
            continue;
          }
          const sent = await api.channels.createMessage(channel, {
            content: message.content,
            allowed_mentions: { parse: [] },
          }, { signal });
          this.event(request, "delivery_ack", { key: message.key, message: sent.id });
        }
      }
      return messages.map((message) =>
        this.last<{ message: string }>(request, "delivery_ack", "key", message.key)!.message
      );
    } catch (error) {
      this.#db.prepare(
        "UPDATE deliveries SET expires=0,state=CASE WHEN state='sending' THEN 'uncertain' ELSE state END WHERE owner=? AND state IN ('queued','sending')",
      )
        .run(owner);
      throw error;
    } finally {
      globalThis.clearInterval(heartbeat);
    }
  }

  open(
    context?: Pick<InvocationContext, "policy" | "member" | "channel">,
  ): (Request & { ready: boolean; abort: boolean; observationKey: string })[] {
    this.#db.prepare(`INSERT INTO request_events(request,kind,data)
      SELECT id,'failure',json_object('code','TemporaryInputLost','stage','admission') FROM requests
      WHERE is_open AND persistent=0 AND json_type(facts,'$.invocation_attempted') IS NULL
      AND json_type(facts,'$.abort_requested') IS NULL AND id NOT IN (SELECT value FROM json_each(?))`)
      .run(JSON.stringify([...this.#temporary.keys()]));
    return this.#db.prepare(`SELECT record,ready,abort,observation_key FROM queue
      WHERE :policy IS NULL OR policy=:policy AND member=:member AND (channel=:channel OR destination=:channel)
      ORDER BY replacing DESC,length(message),message,sequence`)
      .all({ policy: context?.policy ?? null, member: context?.member ?? null, channel: context?.channel ?? null }).map(
        (row) => {
          const request: Request = JSON.parse(row.record as string);
          return {
            ...request,
            input: this.#temporary.get(request.id) ?? request.input,
            ready: !!row.ready,
            abort: !!row.abort,
            observationKey: row.observation_key as string,
          };
        },
      );
  }

  known(messages: string[], context: InvocationContext): Set<string> {
    return new Set(
      this.#db.prepare(`WITH owned AS (
      SELECT id,message,persistent,facts FROM request_rows
      WHERE persistent=0 OR policy=:policy AND member=:member AND destination=:channel)
      SELECT message FROM owned WHERE message IN (SELECT value FROM json_each(:messages))
        AND (persistent=0 OR json_type(facts,'$.application_accepted') IS NOT NULL)
      UNION SELECT json_extract(a.data,'$.message') FROM request_events a JOIN request_events d
        ON d.request=a.request AND d.kind='delivery_attempt' AND json_extract(d.data,'$.key')=json_extract(a.data,'$.key')
      WHERE a.kind='delivery_ack' AND (a.request IN (SELECT id FROM owned) OR json_extract(d.data,'$.persistent')=0)
        AND json_extract(a.data,'$.message') IN (SELECT value FROM json_each(:messages))`)
        .all({
          policy: context.policy,
          member: context.member,
          channel: context.channel,
          messages: JSON.stringify(messages),
        }).map((row) => row.message as string),
    );
  }

  unattached(request: string): (Request & { input: string })[] {
    return this.#db.prepare(
      `SELECT record FROM request_rows WHERE id IN (SELECT previous FROM superseded WHERE request=?)
      AND persistent=1 AND json_type(facts,'$.application_accepted') IS NULL`,
    ).all(request).map((row) => JSON.parse(row.record as string));
  }

  cursor(source: string): string | undefined {
    return this.#db.prepare("SELECT message FROM cursors WHERE source=?").get(source)?.message as string | undefined;
  }

  advance(source: string, message: string): void {
    this.#db.prepare(
      `INSERT INTO cursors(source,message) VALUES(?,?) ON CONFLICT(source) DO UPDATE SET message=excluded.message
      WHERE length(excluded.message)>length(cursors.message) OR length(excluded.message)=length(cursors.message) AND excluded.message>cursors.message`,
    ).run(source, message);
  }
}
