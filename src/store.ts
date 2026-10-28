import { DatabaseSync } from "node:sqlite";
import { AgentError } from "@darkhorseprojects/portable-agents";
import type { Diagnostic } from "./agent.ts";
import type { API } from "@discordjs/core/http-only";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import type { ConnectorConfig, InvocationContext, Overrides } from "./config.ts";
import { render } from "./discord/renderer.ts";

export type CapabilityContext = InvocationContext & { parent?: string; messageChannel?: string };
type Facts = Partial<{
  preparation_started: Record<string, never>;
  invocation_attempted: Record<string, never>;
  application_accepted: { run: number; branch: number };
  application_failed: Record<string, never>;
  abort_requested: { replacement?: string; member?: string };
  cancelled: { run?: number; state?: "cancelled" | "completed" };
  delivered: { value?: unknown };
  observation_detached: Record<string, never>;
  observation_resumed: Record<string, never>;
  failure: { stage?: string; branch?: number; code?: string };
  thread_attempt: Record<string, never>;
  thread_ready: { channel: string };
  diagnostic: { code: string; level: string };
  delivery_attempt: { key: string; channel: string; persistent?: boolean };
  delivery_ack: { key: string; message: string };
}>;
export type Authority = {
  request: string;
  context: CapabilityContext;
  expires: number | null;
  maximumBytes: number;
  deployment: string;
};
export type Request = {
  facts: Facts;
  id: string;
  deployment: string;
  grantExpiresAt: number | null;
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
    peer?: { directory: string; scope: string };
  };
};
export type Delivery = {
  content: string;
  key: string;
  persistent?: boolean;
  mentions?: string[];
  presentation?: { agent: string; request: string; branch: number; kind: string; event: number };
};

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
        grant_expires_at INTEGER GENERATED ALWAYS AS (json_extract(admission,'$.grantExpiresAt')) VIRTUAL,
        facts TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(facts)),
        is_open INTEGER GENERATED ALWAYS AS (json_type(facts,'$.cancelled') IS NULL AND
          json_type(facts,'$.delivered') IS NULL AND json_type(facts,'$.failure') IS NULL) STORED,
        created_at TEXT NOT NULL DEFAULT(strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        CHECK(persistent=1 OR input IS NULL),
        CHECK(persistent=0 OR json_type(input,'$.author') IS 'text' AND json_type(input,'$.at') IS 'text')
      ) STRICT;
      CREATE INDEX requests_open ON requests(is_open);
      CREATE INDEX request_replacement ON requests(json_extract(facts,'$.abort_requested.replacement'));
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
      CREATE TABLE sending(id INTEGER PRIMARY KEY REFERENCES request_events(id),expires INTEGER NOT NULL) STRICT;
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
      CREATE TRIGGER replace_request AFTER INSERT ON requests WHEN json_extract(new.source,'$.replace') BEGIN
        INSERT INTO request_events(request,kind,data)
          SELECT p.id,'abort_requested',json_object('replacement',a.id)
          FROM request_rows a JOIN request_rows p ON a.policy=p.policy AND a.member=p.member
            AND (a.channel=p.channel OR a.channel=p.destination) AND a.id<>p.id
          WHERE (a.id=new.id OR p.id=new.id) AND a.replacing AND a.is_open AND p.is_open AND NOT p.abort
            AND (length(a.message)>length(p.message) OR length(a.message)=length(p.message) AND a.message>p.message)
            AND (p.replacing OR json_type(p.facts,'$.preparation_started') IS NOT NULL)
          GROUP BY p.id;
      END;
      CREATE TABLE cursors(source TEXT PRIMARY KEY,message TEXT NOT NULL) STRICT;
      CREATE TABLE capabilities (
        scope TEXT PRIMARY KEY,request TEXT NOT NULL UNIQUE REFERENCES requests(id),maximum_bytes INTEGER NOT NULL
      ) STRICT;
      CREATE VIEW authorities AS SELECT c.scope,c.maximum_bytes,
        json_object('request',r.id,'deployment',r.deployment,'expires',r.grant_expires_at,
          'context',json_patch(r.context,json_object('channel',coalesce(json_extract(r.facts,'$.thread_ready.channel'),json_extract(r.context,'$.channel')),
            'parent',CASE WHEN json_extract(r.source,'$.createThread') THEN json_extract(r.context,'$.channel') ELSE json_extract(r.source,'$.parent') END,
            'messageChannel',CASE WHEN NOT json_extract(r.source,'$.command') THEN json_extract(r.context,'$.channel') END))) authority
        FROM capabilities c JOIN requests r ON r.id=c.request
        WHERE r.is_open AND json_type(r.facts,'$.abort_requested') IS NULL;
      PRAGMA user_version=1;`);
        }
        this.#db.exec("COMMIT");
      }
      if (
        !this.#db.prepare(
          `SELECT name FROM pragma_table_xinfo('requests') WHERE name='grant_expires_at' AND "notnull"=0`,
        ).get()
      ) {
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

  grant(request: string) {
    if (!Deno.build.standalone) throw new Error("Discord capabilities require the compiled agc executable");
    const scope = this.#db.prepare(
      "INSERT INTO capabilities(scope,request,maximum_bytes) VALUES(?,?,?) ON CONFLICT(request) DO UPDATE SET request=excluded.request RETURNING scope",
    ).get(
      crypto.getRandomValues(new Uint8Array(32)).toHex(),
      request,
      this.config.limits.rpc_bytes,
    )!.scope as string;
    const authority = this.authority(scope);
    return {
      module: join(this.config.directory, ".agc", "libraries", "discord.janet"),
      config: {
        scope,
        maximumBytes: authority.maximumBytes,
        timeoutMs: authority.expires === null ? 0 : Math.max(1, authority.expires - Date.now()),
        command: [Deno.execPath(), "capability", this.config.directory],
      },
    };
  }

  authority(scope: string): Authority {
    const row = this.#db.prepare(
      "SELECT json_set(authority,'$.maximumBytes',min(maximum_bytes,?)) authority FROM authorities WHERE scope=? AND (json_extract(authority,'$.expires') IS NULL OR json_extract(authority,'$.expires')>?)",
    ).get(this.config.limits.rpc_bytes, scope, Date.now());
    if (!row) throw new Error("Capability scope expired or revoked");
    return JSON.parse(row.authority as string);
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
    if (["delivered", "cancelled", "failure"].includes(kind)) this.#temporary.delete(request);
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
  ): Promise<void> {
    for (const value of values) {
      const { frame, messages: parts } = render(value);
      const root = frame.caller === null || frame.caller.agent !== frame.agent;
      if (root) {
        const accepted = this.last<{ run: number; branch: number }>(request, "application_accepted");
        if (
          frame.request !== request ||
          (accepted ? accepted.branch !== frame.branch || accepted.run !== frame.run : frame.kind !== "user")
        ) {
          throw new AgentError("InvalidPresentation", "root execution changed", undefined, { accepted, frame });
        }
        if (!accepted) this.event(request, "application_accepted", { run: frame.run, branch: frame.branch });
      }
      await this.deliver(request, parts, channel, api, signal);
      if (root && frame.kind === "error") this.event(request, "application_failed");
    }
  }

  async deliver(
    request: string,
    messages: readonly Delivery[],
    channel: string,
    api: API,
    signal: AbortSignal,
  ): Promise<string[]> {
    for (const message of messages) {
      signal.throwIfAborted();
      if (this.last(request, "delivery_ack", "key", message.key)) continue;
      this.#db.exec("BEGIN IMMEDIATE");
      let reserved, id;
      try {
        reserved = this.#db.prepare(`INSERT INTO request_events(request,kind,data)
          SELECT id,'delivery_attempt',CASE WHEN persistent=1 AND json_extract(:data,'$.persistent')
            THEN json(:data) ELSE json_remove(:data,'$.content') END FROM requests
          WHERE id=:request AND is_open AND json_type(facts,'$.abort_requested') IS NULL
            AND (:maximum=0 OR (SELECT count(*) FROM request_events WHERE request=:request AND kind='delivery_attempt')<:maximum)
          ON CONFLICT DO NOTHING RETURNING id`).get({
          request,
          maximum: this.config.limits.output_messages,
          data: JSON.stringify({ ...message, channel }),
        });
        id = reserved?.id ?? this.#db.prepare(
          "SELECT id FROM request_events WHERE request=? AND kind='delivery_attempt' AND json_extract(data,'$.key')=?",
        ).get(request, message.key)?.id;
        if (id === undefined) {
          const open = this.#db.prepare(
            "SELECT id FROM requests WHERE id=? AND is_open AND json_type(facts,'$.abort_requested') IS NULL",
          ).get(request);
          throw new AgentError(
            open ? "OutputMessageLimit" : "RequestClosed",
            open
              ? `output_messages=${this.config.limits.output_messages} exhausted; set 0 for unlimited`
              : "Request closed",
          );
        }
        if (reserved) {
          this.#db.prepare("INSERT INTO sending(id,expires) VALUES(?,?)")
            .run(id, Date.now() + this.config.limits.stop_ms);
        }
        this.#db.exec("COMMIT");
      } catch (error) {
        this.#db.exec("ROLLBACK");
        throw error;
      }
      const heartbeat = reserved && globalThis.setInterval(() => {
        this.#db.prepare("UPDATE sending SET expires=? WHERE id=?").run(Date.now() + this.config.limits.stop_ms, id);
      }, Math.max(1, Math.floor(this.config.limits.stop_ms / 3)));
      try {
        while (!this.last(request, "delivery_ack", "key", message.key)) {
          signal.throwIfAborted();
          if (
            !this.#db.prepare(
              "SELECT id FROM requests WHERE id=? AND is_open AND json_type(facts,'$.abort_requested') IS NULL",
            ).get(request)
          ) {
            throw new Error("Observation interrupted before delivery");
          }
          if (!reserved) {
            if (
              !this.#db.prepare("SELECT id FROM sending WHERE id=? AND expires>?").get(id, Date.now()) &&
              !this.last(request, "delivery_ack", "key", message.key)
            ) {
              throw new Error(`AMBIGUOUS delivery ${message.key}; inspect before resending`);
            }
            await setTimeout(Math.min(100, this.config.limits.stop_ms), undefined, { signal });
            continue;
          }
          const sent = await api.channels.createMessage(channel, {
            content: message.content,
            allowed_mentions: { parse: [], users: message.mentions },
          }, { signal });
          this.event(request, "delivery_ack", { key: message.key, message: sent.id });
        }
      } finally {
        if (reserved) {
          globalThis.clearInterval(heartbeat);
          this.#db.prepare("DELETE FROM sending WHERE id=?").run(id);
        }
      }
    }
    return messages.map((message) =>
      this.last<{ message: string }>(request, "delivery_ack", "key", message.key)!.message
    );
  }

  open(
    context?: Pick<InvocationContext, "policy" | "member" | "channel">,
  ): (Request & { ready: boolean; abort: boolean; detached: boolean; observationKey: string })[] {
    this.#db.prepare(`INSERT INTO request_events(request,kind,data)
      SELECT id,'failure',json_object('code','TemporaryInputLost','stage','admission') FROM requests
      WHERE is_open AND persistent=0 AND json_type(facts,'$.invocation_attempted') IS NULL
      AND json_type(facts,'$.abort_requested') IS NULL AND id NOT IN (SELECT value FROM json_each(?))`)
      .run(JSON.stringify([...this.#temporary.keys()]));
    return this.#db.prepare(`WITH ranked AS (
      SELECT *,row_number() OVER (PARTITION BY lane ORDER BY
        (json_type(facts,'$.preparation_started') IS NOT NULL) DESC,replacing DESC,sequence) position
      FROM request_rows WHERE is_open OR abort AND json_type(facts,'$.cancelled') IS NULL
    ) SELECT record,abort,id||iif(abort,':abort','') observation_key,
      (SELECT kind FROM request_events WHERE request=r.id AND kind IN ('observation_detached','observation_resumed') ORDER BY id DESC LIMIT 1)='observation_detached' detached,
      CASE WHEN abort THEN (SELECT kind FROM request_events
        WHERE request=r.id AND kind IN ('abort_requested','failure') ORDER BY id DESC LIMIT 1)='abort_requested'
      ELSE position=1 AND (SELECT kind FROM request_events WHERE request=r.id AND kind IN ('observation_detached','observation_resumed') ORDER BY id DESC LIMIT 1) IS NOT 'observation_detached' AND NOT EXISTS(SELECT 1 FROM ranked b WHERE b.abort
        AND b.policy=r.policy AND b.member=r.member AND (b.channel=r.channel OR b.destination=r.channel)) END ready
      FROM ranked r
      WHERE :policy IS NULL OR policy=:policy AND member=:member AND (channel=:channel OR destination=:channel)
      ORDER BY replacing DESC,sequence`)
      .all({ policy: context?.policy ?? null, member: context?.member ?? null, channel: context?.channel ?? null }).map(
        (row) => {
          const request: Request = JSON.parse(row.record as string);
          return {
            ...request,
            input: this.#temporary.get(request.id) ?? request.input,
            ready: !!row.ready,
            abort: !!row.abort,
            detached: !!row.detached,
            observationKey: row.observation_key as string,
          };
        },
      );
  }

  provenance(message: string, peers: string[] = []): Record<string, unknown> | undefined {
    for (const directory of [this.config.directory, ...peers]) {
      const path = join(directory, ".agc", "requests.db");
      if (directory !== this.config.directory) {
        try {
          Deno.statSync(path);
        } catch (error) {
          if (error instanceof Deno.errors.NotFound) continue;
          throw error;
        }
      }
      const db = directory === this.config.directory ? this.#db : new DatabaseSync(path, { readOnly: true });
      try {
        const row = db.prepare(`SELECT json_extract(d.data,'$.presentation') presentation
          FROM request_events a JOIN request_events d ON d.request=a.request AND d.kind='delivery_attempt'
            AND json_extract(d.data,'$.key')=json_extract(a.data,'$.key')
          WHERE a.kind='delivery_ack' AND json_extract(a.data,'$.message')=?`).get(message);
        if (row) {
          return row.presentation ? JSON.parse(row.presentation as string) : { kind: "capability", agent: directory };
        }
      } finally {
        if (db !== this.#db) db.close();
      }
    }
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
      `WITH RECURSIVE previous(id) AS (
        SELECT id FROM requests WHERE json_extract(facts,'$.abort_requested.replacement')=? UNION
        SELECT r.id FROM requests r JOIN previous p ON json_extract(r.facts,'$.abort_requested.replacement')=p.id
      ) SELECT record FROM request_rows WHERE id IN previous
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
