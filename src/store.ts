import { DatabaseSync, type StatementSync } from "node:sqlite";
import { join } from "@std/path";
import type { InvocationContext } from "./config.ts";

export type CapabilityContext = {
  application: string;
  policy: string;
  memberId: string;
  channelId: string;
  parentChannelId?: string;
  guildId?: string;
  messageId?: string;
  messageChannelId?: string;
};
export type Authority = {
  request?: string;
  context: CapabilityContext;
  models: string[];
  expires: number;
  maximumBytes: number;
  deployment: string;
};

export type Admission = {
  id: string;
  createdAt: string;
  deployment: string;
  grantExpiresAt: number;
  context: InvocationContext;
  input: string;
  overrides: Record<"input" | "config", Record<string, unknown>>;
  source: {
    command: boolean;
    kind: "text" | "code" | "commit";
    preferences: Record<string, unknown>;
    history?: string[];
    interrupts?: string[];
    channel: string;
    parent?: string;
    createThread: boolean;
    attachments: { id: string; contentType: string | null; size: number }[];
  };
};

export class Store {
  readonly #db: DatabaseSync;
  readonly #statements = new Map<string, StatementSync>();

  constructor(directory: string) {
    const state = join(directory, ".agc");
    Deno.mkdirSync(state, { recursive: true, mode: 0o700 });
    const path = join(state, "requests.db");
    this.#db = new DatabaseSync(path);
    if (Deno.build.os !== "windows") Deno.chmodSync(path, 0o600);
    this.#db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000");
    const version = this.#db.prepare("PRAGMA user_version").get()!.user_version;
    if (version !== 0 && version !== 1) throw new Error("unsupported Connector ledger format");
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS requests (
        id TEXT PRIMARY KEY, input_key TEXT NOT NULL UNIQUE,
        context TEXT NOT NULL CHECK(json_valid(context)), input TEXT NOT NULL,
        overrides TEXT NOT NULL CHECK(json_valid(overrides)), source TEXT NOT NULL CHECK(json_valid(source)),
        deployment TEXT NOT NULL, grant_expires_at INTEGER NOT NULL,
        created_at TEXT NOT NULL DEFAULT(strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      ) STRICT;
      CREATE TABLE IF NOT EXISTS request_events (
        id INTEGER PRIMARY KEY, request TEXT NOT NULL REFERENCES requests(id),
        kind TEXT NOT NULL CHECK(kind IN ('prepared','started','attached','delivered','cancelled','rejected','failure',
          'delivery_attempt','delivery_ack','owned','thread_attempt','thread_ready','detached','abort_requested')),
        data TEXT NOT NULL CHECK(json_valid(data)),
        created_at TEXT NOT NULL DEFAULT(strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      ) STRICT;
      CREATE INDEX IF NOT EXISTS events_by_request ON request_events(request,kind,id);
      CREATE UNIQUE INDEX IF NOT EXISTS delivery_intent ON request_events(request,json_extract(data,'$.key')) WHERE kind='delivery_attempt';
      CREATE UNIQUE INDEX IF NOT EXISTS delivery_receipt ON request_events(request,json_extract(data,'$.key')) WHERE kind='delivery_ack';
      CREATE VIEW IF NOT EXISTS admissions AS SELECT r.*,r.rowid sequence,
        json_object('id',id,'createdAt',created_at,'deployment',deployment,'grantExpiresAt',grant_expires_at,
          'context',json(context),'input',input,'overrides',json(overrides),'source',json(source)) record FROM requests r;
      CREATE TABLE IF NOT EXISTS cursors(channel TEXT PRIMARY KEY,message TEXT NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS catchup(message TEXT PRIMARY KEY,lane TEXT NOT NULL,text TEXT NOT NULL) STRICT;
      CREATE INDEX IF NOT EXISTS catchup_lane ON catchup(lane,message);
      CREATE TABLE IF NOT EXISTS capabilities (
        scope TEXT PRIMARY KEY,request TEXT UNIQUE REFERENCES requests(id),
        authority TEXT NOT NULL CHECK(json_valid(authority)),capacity TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(capacity))
      ) STRICT;
      PRAGMA user_version=1;
    `);
    const events = this.#db.prepare("SELECT sql FROM sqlite_schema WHERE name='request_events'").get()!;
    const columns = this.#db.prepare(
      "SELECT count(*) n FROM pragma_table_info('requests') WHERE name IN ('deployment','grant_expires_at')",
    ).get()!;
    const stale = this.#db.prepare(
      "SELECT id FROM requests WHERE json_extract(source,'$.kind') IS NULL LIMIT 1",
    ).get();
    if (!(events.sql as string).includes("'detached'") || columns.n !== 2 || stale) {
      this.#db.close();
      throw new Error("stale Connector ledger; preserve it and provision a fresh ledger");
    }
  }

  #statement(sql: string): StatementSync {
    return this.#statements.getOrInsertComputed(sql, () => this.#db.prepare(sql));
  }

  close(): void {
    this.#db.close();
  }

  admit(value: Omit<Admission, "createdAt">, key: string, active?: string): Admission {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const lane = JSON.stringify([value.context.policy, value.context.member, value.source.channel]);
      const candidates = value.source.interrupts === undefined
        ? []
        : this.open().filter((item) =>
          item.context.policy === value.context.policy && item.context.member === value.context.member &&
          (item.source.channel === value.source.channel ||
            this.last<{ channel: string }>(item.id, "thread_ready")?.channel === value.source.channel) &&
          (item.source.interrupts !== undefined || item.id === active || this.last(item.id, "prepared") ||
            this.last(item.id, "started"))
        );
      const newer = candidates.find((item) =>
        item.source.interrupts !== undefined && BigInt(item.context.message) > BigInt(value.context.message)
      );
      const interrupted = newer ? [] : candidates;
      const interrupts = value.source.interrupts === undefined
        ? undefined
        : [...new Set(interrupted.flatMap((item) => [item.id, ...item.source.interrupts ?? []]))];
      const history = value.source.kind === "text"
        ? [
          ...new Set([
            ...this.#statement("SELECT text FROM catchup WHERE lane=? ORDER BY length(message),message").all(lane)
              .map((row) => row.text as string),
            ...interrupted.filter((item) => !this.last(item.id, "attached")).flatMap((item) => [
              ...item.source.history ?? [],
              `[Interrupted request ${item.id}; admission is not proof of execution]\n${item.input}`,
            ]),
          ]),
        ]
        : [];
      this.#statement(`INSERT INTO requests(id,input_key,context,input,overrides,source,deployment,grant_expires_at)
      VALUES(?,?,?,?,?,?,?,?)
      ON CONFLICT(input_key) DO NOTHING`).run(
        value.id,
        key,
        JSON.stringify(value.context),
        value.input,
        JSON.stringify(value.overrides),
        JSON.stringify({ ...value.source, interrupts, ...(history.length ? { history } : {}) }),
        value.deployment,
        value.grantExpiresAt,
      );
      const row = this.#statement("SELECT id,record FROM admissions WHERE input_key=?").get(key)!;
      if (row.id === value.id) {
        for (const item of newer ? [value] : interrupted) {
          if (!this.last(item.id, "abort_requested")) {
            this.event(item.id, "abort_requested", { replacement: newer?.id ?? value.id });
          }
        }
        if (!newer && history.length) this.#statement("DELETE FROM catchup WHERE lane=?").run(lane);
      }
      this.advance(value.source.channel, value.context.message);
      this.#db.exec("COMMIT");
      return JSON.parse(row.record as string);
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  grant(authority: Authority): string {
    const scope = crypto.getRandomValues(new Uint8Array(32)).toHex();
    this.#statement("INSERT INTO capabilities(scope,request,authority) VALUES(?,?,?) ON CONFLICT(request) DO NOTHING")
      .run(scope, authority.request ?? null, JSON.stringify(authority));
    return authority.request
      ? this.#statement("SELECT scope FROM capabilities WHERE request=?").get(authority.request)!.scope as string
      : scope;
  }

  authority(scope: string): Authority {
    const row = this.#statement("SELECT request,authority FROM capabilities WHERE scope=?").get(scope);
    if (!row) throw new Error("Unknown capability scope");
    const authority: Authority = JSON.parse(row.authority as string);
    if (
      authority.expires <= Date.now() || row.request && this.#statement(
          "SELECT id FROM request_events WHERE request=? AND kind IN ('abort_requested','cancelled','rejected') LIMIT 1",
        ).get(row.request as string)
    ) throw new Error("Capability scope expired or revoked");
    return authority;
  }

  capacity(scope: string, values?: Record<string, number>): Record<string, number> {
    if (values) this.#statement("UPDATE capabilities SET capacity=? WHERE scope=?").run(JSON.stringify(values), scope);
    return JSON.parse(
      this.#statement("SELECT capacity FROM capabilities WHERE scope=?").get(scope)!.capacity as string,
    );
  }

  revoke(scope: string): void {
    this.#statement("DELETE FROM capabilities WHERE scope=?").run(scope);
  }

  event(request: string, kind: string, data: object = {}): void {
    this.#statement("INSERT INTO request_events(request,kind,data) VALUES(?,?,?)").run(
      request,
      kind,
      JSON.stringify(data),
    );
  }

  last<T>(request: string, kind: string): T | undefined {
    const row = this.#statement("SELECT data FROM request_events WHERE request=? AND kind=? ORDER BY id DESC LIMIT 1")
      .get(request, kind);
    return row && JSON.parse(row.data as string) as T;
  }

  facts<T>(request: string, kind: string): T[] {
    return this.#statement("SELECT data FROM request_events WHERE request=? AND kind=? ORDER BY id").all(request, kind)
      .map((row) => JSON.parse(row.data as string) as T);
  }

  open(): Admission[] {
    return this.#statement(`SELECT record FROM admissions r WHERE NOT EXISTS(
      SELECT 1 FROM request_events e WHERE e.request=r.id AND e.kind IN ('cancelled','rejected'))
      AND (EXISTS(SELECT 1 FROM request_events e WHERE e.request=r.id AND e.kind='abort_requested')
        OR NOT EXISTS(SELECT 1 FROM request_events e WHERE e.request=r.id AND e.kind IN ('delivered','failure')))
      ORDER BY (json_type(r.source,'$.interrupts') IS 'array') DESC,
        length(json_extract(r.context,'$.message')),json_extract(r.context,'$.message'),r.sequence`)
      .all().map((row) => JSON.parse(row.record as string));
  }

  catchUp(context: InvocationContext, text: string, key: string, limit: number): void {
    const lane = JSON.stringify([context.policy, context.member, context.channel]);
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      this.#statement(`INSERT INTO catchup(message,lane,text) SELECT ?,?,?
        WHERE NOT EXISTS(SELECT 1 FROM requests WHERE input_key=?) ON CONFLICT(message) DO NOTHING`)
        .run(context.message, lane, text, key);
      this.#statement(`DELETE FROM catchup WHERE lane=? AND message NOT IN
        (SELECT message FROM catchup WHERE lane=? ORDER BY length(message) DESC,message DESC LIMIT ?)`)
        .run(lane, lane, limit);
      this.advance(context.channel, context.message);
      this.#db.exec("COMMIT");
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  cursor(channel: string): string | undefined {
    const scanned = this.#statement("SELECT message FROM cursors WHERE channel=?").get(channel);
    return scanned?.message as string | undefined;
  }

  advance(channel: string, message: string): void {
    this.#statement(
      `INSERT INTO cursors(channel,message) VALUES(?,?) ON CONFLICT(channel) DO UPDATE SET message=excluded.message
      WHERE length(excluded.message)>length(cursors.message) OR length(excluded.message)=length(cursors.message) AND excluded.message>cursors.message`,
    )
      .run(channel, message);
  }

  channels(): string[] {
    return this.#statement(
      "SELECT channel FROM cursors UNION SELECT json_extract(source,'$.channel') channel FROM requests",
    )
      .all().map((row) => row.channel as string);
  }
}
