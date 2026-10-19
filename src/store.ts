import { DatabaseSync } from "node:sqlite";
import { join } from "@std/path";
import type { InvocationContext } from "./config.ts";

export type CapabilityContext = InvocationContext & { parent?: string; messageChannel?: string };
type Facts = {
  started?: object;
  attached?: object;
  abort_requested?: object;
  cancelled?: object;
  delivered?: object;
  failure?: object;
  thread_attempt?: object;
  thread_ready?: { channel: string };
  detached?: { retryAt?: number };
};
type RequestEvent = keyof Facts | "delivery_attempt" | "delivery_ack" | "owned";
export type Authority = {
  request?: string;
  context: CapabilityContext;
  models: string[];
  expires: number;
  maximumBytes: number;
  deployment: string;
};

export type Admission = {
  facts: Facts;
  id: string;
  createdAt: string;
  deployment: string;
  grantExpiresAt: number;
  context: InvocationContext;
  input: string | null;
  persistent: boolean;
  overrides: Record<string, unknown>;
  source: {
    command: boolean;
    kind: "text" | "code" | "save";
    preferences: Record<string, unknown>;
    interrupts?: string[];
    parent?: string;
    createThread: boolean;
  };
};

export class Store {
  readonly #db: DatabaseSync;
  readonly #temporary = new Map<string, string>();

  constructor(directory: string) {
    const state = join(directory, ".agc");
    Deno.mkdirSync(state, { recursive: true, mode: 0o700 });
    const path = join(state, "requests.db");
    this.#db = new DatabaseSync(path);
    try {
      if (Deno.build.os !== "windows") Deno.chmodSync(path, 0o600);
      this.#db.exec(
        "PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000",
      );
      const version = this.#db.prepare("PRAGMA user_version").get()!.user_version;
      if (![0, 2].includes(Number(version))) {
        throw new Error("incompatible Connector ledger; preserve it and provision a fresh deployment");
      }
      if (Number(version) === 0) {
        this.#db.exec("BEGIN IMMEDIATE");
        try {
          if (Number(this.#db.prepare("PRAGMA user_version").get()!.user_version) === 0) {
            this.#db.exec(`
      CREATE TABLE requests (
        id TEXT PRIMARY KEY, input_key TEXT NOT NULL UNIQUE,
        persistent INTEGER NOT NULL CHECK(persistent IN (0,1)),
        context TEXT NOT NULL CHECK(json_valid(context)), input TEXT CHECK(input IS NULL OR json_valid(input)),
        overrides TEXT NOT NULL CHECK(json_valid(overrides)), source TEXT NOT NULL CHECK(json_valid(source)),
        deployment TEXT NOT NULL, grant_expires_at INTEGER NOT NULL,
        created_at TEXT NOT NULL DEFAULT(strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        CHECK(persistent=1 OR input IS NULL),
        CHECK(persistent=0 OR json_type(input,'$.author') IS 'text' AND json_type(input,'$.at') IS 'text')
      ) STRICT;
      CREATE TABLE request_events (
        id INTEGER PRIMARY KEY, request TEXT NOT NULL REFERENCES requests(id),
        kind TEXT NOT NULL CHECK(kind IN ('started','attached','delivered','cancelled','failure',
          'delivery_attempt','delivery_ack','owned','thread_attempt','thread_ready','detached','abort_requested')),
        data TEXT NOT NULL CHECK(json_valid(data)),
        created_at TEXT NOT NULL DEFAULT(strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      ) STRICT;
      CREATE INDEX events_by_request ON request_events(request,kind,id);
      CREATE UNIQUE INDEX delivery_intent ON request_events(request,json_extract(data,'$.key')) WHERE kind='delivery_attempt';
      CREATE UNIQUE INDEX delivery_receipt ON request_events(request,json_extract(data,'$.key')) WHERE kind='delivery_ack';
      CREATE VIEW admissions AS WITH snapshot AS (
        SELECT r.*,r.rowid sequence,(SELECT json_group_object(kind,json(data)) FROM (
          SELECT kind,data FROM request_events WHERE request=r.id
          AND kind NOT IN ('delivery_attempt','delivery_ack','owned') ORDER BY id)) facts FROM requests r
      ) SELECT r.*,json_object('id',id,'createdAt',created_at,'deployment',deployment,'grantExpiresAt',grant_expires_at,
        'context',json(context),'input',input,'persistent',json(iif(persistent,'true','false')),
        'overrides',json(overrides),'source',json(source),'facts',json(facts)) record FROM snapshot r;
      CREATE TABLE cursors(source TEXT PRIMARY KEY,message TEXT NOT NULL) STRICT;
      CREATE TABLE capabilities (
        scope TEXT PRIMARY KEY,request TEXT UNIQUE REFERENCES requests(id),
        authority TEXT NOT NULL CHECK(json_valid(authority)),capacity TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(capacity))
      ) STRICT;
      PRAGMA user_version=2;
    `);
          }
          this.#db.exec("COMMIT");
        } catch (error) {
          this.#db.exec("ROLLBACK");
          throw error;
        }
      }
    } catch (error) {
      this.#db.close();
      throw error;
    }
  }

  close(): void {
    this.#db.close();
  }

  admit(
    value: Omit<Admission, "createdAt" | "facts" | "input"> & { input: string },
    key: string,
    active?: string,
  ): Admission {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const candidates = value.source.interrupts === undefined
        ? []
        : this.open().filter((item) =>
          item.context.policy === value.context.policy && item.context.member === value.context.member &&
          (item.context.channel === value.context.channel ||
            item.facts.thread_ready?.channel === value.context.channel) &&
          (item.source.interrupts !== undefined || item.id === active || item.facts.thread_attempt ||
            item.facts.started)
        );
      const newer = candidates.find((item) =>
        item.source.interrupts !== undefined && BigInt(item.context.message) > BigInt(value.context.message)
      );
      const interrupted = newer ? [] : candidates;
      const interrupts = value.source.interrupts === undefined
        ? undefined
        : [...new Set(interrupted.flatMap((item) => [item.id, ...item.source.interrupts ?? []]))];
      this.#db.prepare(
        `INSERT INTO requests(id,input_key,persistent,context,input,overrides,source,deployment,grant_expires_at)
      VALUES(?,?,?,?,?,?,?,?,?)
      ON CONFLICT(input_key) DO NOTHING`,
      ).run(
        value.id,
        key,
        Number(value.persistent),
        JSON.stringify(value.context),
        value.persistent ? value.input : null,
        JSON.stringify(value.overrides),
        JSON.stringify({ ...value.source, interrupts }),
        value.deployment,
        value.grantExpiresAt,
      );
      const row = this.#db.prepare("SELECT id FROM requests WHERE input_key=?").get(key)!;
      if (row.id === value.id) {
        for (const item of newer ? [value] : interrupted) {
          if (!this.last(item.id, "abort_requested")) {
            this.event(item.id, "abort_requested", { replacement: newer?.id ?? value.id });
          }
        }
      }
      const admission: Admission = JSON.parse(
        this.#db.prepare("SELECT record FROM admissions WHERE id=?").get(row.id as string)!.record as string,
      );
      this.#db.exec("COMMIT");
      if (!value.persistent && row.id === value.id) this.#temporary.set(admission.id, value.input);
      return { ...admission, input: this.#temporary.get(admission.id) ?? admission.input };
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  grant(authority: Authority): string {
    const scope = crypto.getRandomValues(new Uint8Array(32)).toHex();
    this.#db.prepare("INSERT INTO capabilities(scope,request,authority) VALUES(?,?,?) ON CONFLICT(request) DO NOTHING")
      .run(scope, authority.request ?? null, JSON.stringify(authority));
    return authority.request
      ? this.#db.prepare("SELECT scope FROM capabilities WHERE request=?").get(authority.request)!.scope as string
      : scope;
  }

  authority(scope: string): Authority {
    const row = this.#db.prepare("SELECT request,authority FROM capabilities WHERE scope=?").get(scope);
    if (!row) throw new Error("Unknown capability scope");
    const authority: Authority = JSON.parse(row.authority as string);
    if (
      authority.expires <= Date.now() || row.request && this.#db.prepare(
          "SELECT id FROM request_events WHERE request=? AND kind IN ('abort_requested','cancelled') LIMIT 1",
        ).get(row.request as string)
    ) throw new Error("Capability scope expired or revoked");
    return authority;
  }

  capacity(scope: string, values?: Record<string, number>): Record<string, number> {
    if (values) this.#db.prepare("UPDATE capabilities SET capacity=? WHERE scope=?").run(JSON.stringify(values), scope);
    return JSON.parse(
      this.#db.prepare("SELECT capacity FROM capabilities WHERE scope=?").get(scope)!.capacity as string,
    );
  }

  revoke(scope: string): void {
    this.#db.prepare("DELETE FROM capabilities WHERE scope=?").run(scope);
  }

  event(request: string, kind: RequestEvent, data: object = {}): void {
    if (
      this.#db.prepare("SELECT persistent FROM requests WHERE id=?").get(request)?.persistent === 0 ||
      (data as Record<string, unknown>).persistent === false
    ) {
      data = Object.fromEntries(
        Object.entries(data).filter(([key]) =>
          [
            "key",
            "event",
            "channel",
            "run",
            "branch",
            "stage",
            "code",
            "retryAt",
            "replacement",
            "member",
            "state",
            "persistent",
          ].includes(key) ||
          key === "message" && ["owned", "delivery_ack"].includes(kind)
        ),
      );
    }
    this.#db.prepare("INSERT INTO request_events(request,kind,data) VALUES(?,?,?)").run(
      request,
      kind,
      JSON.stringify(data),
    );
    if (["delivered", "cancelled", "failure"].includes(kind)) this.#temporary.delete(request);
  }

  last<T>(request: string, kind: string, key?: string): T | undefined {
    const row = this.#db.prepare(
      "SELECT data FROM request_events WHERE request=? AND kind=?" +
        (key === undefined ? "" : " AND json_extract(data,'$.key')=?") + " ORDER BY id DESC LIMIT 1",
    )
      .get(request, kind, ...(key === undefined ? [] : [key]));
    return row && JSON.parse(row.data as string) as T;
  }

  facts<T>(request: string, kind: string): T[] {
    return this.#db.prepare("SELECT data FROM request_events WHERE request=? AND kind=? ORDER BY id").all(request, kind)
      .map((row) => JSON.parse(row.data as string) as T);
  }

  open(): Admission[] {
    return this.#db.prepare(`SELECT record FROM admissions r WHERE NOT EXISTS(
      SELECT 1 FROM request_events e WHERE e.request=r.id AND e.kind='cancelled')
      AND (EXISTS(SELECT 1 FROM request_events e WHERE e.request=r.id AND e.kind='abort_requested')
        OR NOT EXISTS(SELECT 1 FROM request_events e WHERE e.request=r.id AND e.kind IN ('delivered','failure')))
      ORDER BY (json_type(r.source,'$.interrupts') IS 'array') DESC,
        length(json_extract(r.context,'$.message')),json_extract(r.context,'$.message'),r.sequence`)
      .all().map((row) => {
        const admission: Admission = JSON.parse(row.record as string);
        return { ...admission, input: this.#temporary.get(admission.id) ?? admission.input };
      });
  }

  known(messages: string[], context: InvocationContext): Set<string> {
    return new Set(
      this.#db.prepare(
        `WITH owned AS (SELECT r.id,json_extract(r.context,'$.message') message FROM requests r
          WHERE json_extract(r.context,'$.policy')=? AND json_extract(r.context,'$.member')=?
          AND coalesce((SELECT json_extract(e.data,'$.channel') FROM request_events e WHERE e.request=r.id AND e.kind='thread_ready' ORDER BY e.id DESC LIMIT 1),json_extract(r.context,'$.channel'))=?)
        SELECT o.message FROM owned o WHERE o.message IN (SELECT value FROM json_each(?)) AND (EXISTS(SELECT 1 FROM request_events e WHERE e.request=o.id AND e.kind='attached') OR EXISTS(SELECT 1 FROM requests r WHERE r.id=o.id AND r.persistent=0))
        UNION SELECT json_extract(e.data,'$.message') FROM request_events e JOIN owned o ON o.id=e.request WHERE e.kind IN ('owned','delivery_ack') AND json_extract(e.data,'$.message') IN (SELECT value FROM json_each(?))`,
      )
        .all(context.policy, context.member, context.channel, JSON.stringify(messages), JSON.stringify(messages)).map((
          row,
        ) => row.message as string),
    );
  }

  unattached(ids: string[]): (Admission & { input: string })[] {
    return this.#db.prepare(
      `SELECT record FROM admissions r WHERE id IN (SELECT value FROM json_each(?)) AND persistent=1 AND NOT EXISTS(SELECT 1 FROM request_events e WHERE e.request=r.id AND e.kind='attached')`,
    )
      .all(JSON.stringify(ids)).map((row) => JSON.parse(row.record as string));
  }

  cursor(source: string): string | undefined {
    const scanned = this.#db.prepare("SELECT message FROM cursors WHERE source=?").get(source);
    return scanned?.message as string | undefined;
  }

  advance(source: string, message: string): void {
    this.#db.prepare(
      `INSERT INTO cursors(source,message) VALUES(?,?) ON CONFLICT(source) DO UPDATE SET message=excluded.message
      WHERE length(excluded.message)>length(cursors.message) OR length(excluded.message)=length(cursors.message) AND excluded.message>cursors.message`,
    )
      .run(source, message);
  }
}
