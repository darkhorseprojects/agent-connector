import { DatabaseSync } from "node:sqlite";
import { join } from "@std/path";
import type { InvocationContext } from "./config.ts";

export type CapabilityContext = InvocationContext & { parent?: string; messageChannel?: string };
type Facts =
  & Partial<
    Record<
      | "observing"
      | "started"
      | "attached"
      | "abort_requested"
      | "cancelled"
      | "delivered"
      | "failure"
      | "thread_attempt",
      object
    >
  >
  & {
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
      const version = Number(this.#db.prepare("PRAGMA user_version").get()!.user_version);
      if (![0, 3].includes(version)) {
        throw new Error("incompatible Connector ledger; preserve it and provision a fresh deployment");
      }
      if (version === 0) {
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
        kind TEXT NOT NULL CHECK(kind IN ('observing','started','attached','delivered','cancelled','failure',
          'delivery_attempt','delivery_ack','owned','thread_attempt','thread_ready','detached','abort_requested')),
        data TEXT NOT NULL CHECK(json_valid(data)),
        created_at TEXT NOT NULL DEFAULT(strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      ) STRICT;
      CREATE TRIGGER immutable_events_update BEFORE UPDATE ON request_events BEGIN SELECT raise(ABORT,'immutable request events'); END;
      CREATE TRIGGER immutable_events_delete BEFORE DELETE ON request_events BEGIN SELECT raise(ABORT,'immutable request events'); END;
      CREATE INDEX events_by_request ON request_events(request,kind,id);
      CREATE UNIQUE INDEX delivery_intent ON request_events(request,json_extract(data,'$.key')) WHERE kind='delivery_attempt';
      CREATE UNIQUE INDEX delivery_receipt ON request_events(request,json_extract(data,'$.key')) WHERE kind='delivery_ack';
      CREATE TRIGGER project_event AFTER INSERT ON request_events
        WHEN new.kind NOT IN ('delivery_attempt','delivery_ack','owned') BEGIN
        UPDATE requests SET facts=json_set(facts,'$.'||new.kind,json(new.data)) WHERE id=new.request;
      END;
      CREATE VIEW admissions AS SELECT r.*,r.rowid sequence,
        json_array(json_extract(context,'$.policy'),json_extract(context,'$.member'),json_extract(context,'$.channel')) lane,
        json_type(facts,'$.abort_requested') IS NOT NULL abort,
        json_object('id',id,'createdAt',created_at,'deployment',deployment,'grantExpiresAt',grant_expires_at,
          'context',json(context),'input',input,'persistent',json(iif(persistent,'true','false')),
          'overrides',json(overrides),'source',json(source),'facts',json(facts)) record FROM requests r;
      CREATE VIEW queue AS WITH ranked AS (
        SELECT *,row_number() OVER (PARTITION BY lane ORDER BY (json_type(source,'$.interrupts') IS 'array') DESC,
          length(json_extract(context,'$.message')),json_extract(context,'$.message'),sequence) position
        FROM admissions WHERE is_open
      ) SELECT r.*,id||iif(abort,':abort','') observation_key,
        coalesce(json_extract(facts,'$.detached.retryAt'),0)<=unixepoch('subsec')*1000 AND
        (abort OR position=1 AND NOT EXISTS(SELECT 1 FROM ranked b WHERE b.lane=r.lane AND b.abort)
          AND NOT EXISTS(SELECT 1 FROM json_each(r.source,'$.interrupts') i JOIN requests p ON p.id=i.value
            WHERE json_type(p.facts,'$.cancelled') IS NULL)) ready
        FROM ranked r;
      CREATE TABLE cursors(source TEXT PRIMARY KEY,message TEXT NOT NULL) STRICT;
      CREATE TABLE capabilities (
        scope TEXT PRIMARY KEY,request TEXT UNIQUE REFERENCES requests(id),
        authority TEXT NOT NULL CHECK(json_valid(authority)),catalog TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(catalog))
      ) STRICT;
      PRAGMA user_version=3;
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
    maximum: number,
  ): Admission {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      if (
        !this.#db.prepare("SELECT id FROM requests WHERE input_key=?").get(key) && Number(
            this.#db.prepare(`
        SELECT count(*) n FROM admissions WHERE is_open AND json_type(facts,'$.started') IS NULL
          AND NOT (? AND json_type(source,'$.interrupts') IS 'array' AND json_extract(context,'$.policy')=?
            AND json_extract(context,'$.member')=? AND json_extract(context,'$.channel')=?)`)
              .get(
                Number(value.source.interrupts !== undefined),
                value.context.policy,
                value.context.member,
                value.context.channel,
              )!.n,
          ) >= maximum
      ) {
        throw new Error("Queue capacity exceeded; request rejected.");
      }
      const candidates: Admission[] = value.source.interrupts === undefined ? [] : this.#db.prepare(`
        SELECT record FROM admissions WHERE is_open AND json_extract(context,'$.policy')=? AND json_extract(context,'$.member')=?
          AND (json_extract(context,'$.channel')=? OR json_extract(facts,'$.thread_ready.channel')=?)
          AND (json_type(source,'$.interrupts') IS 'array' OR json_type(facts,'$.observing') IS NOT NULL
            OR json_type(facts,'$.thread_attempt') IS NOT NULL OR json_type(facts,'$.started') IS NOT NULL)`)
        .all(value.context.policy, value.context.member, value.context.channel, value.context.channel)
        .map((row) => JSON.parse(row.record as string));
      const newer = candidates.find((item) =>
        item.source.interrupts !== undefined && BigInt(item.context.message) > BigInt(value.context.message)
      );
      const interrupted = newer ? [] : candidates;
      const interrupts = value.source.interrupts === undefined
        ? undefined
        : [...new Set(interrupted.flatMap((item) => [item.id, ...item.source.interrupts ?? []]))];
      this.#db.prepare(
        `INSERT INTO requests(id,input_key,persistent,context,input,overrides,source,deployment,grant_expires_at)
        VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(input_key) DO NOTHING`,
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
      const id = this.#db.prepare("SELECT id FROM requests WHERE input_key=?").get(key)!.id as string;
      if (id === value.id) {
        for (const item of newer ? [value] : interrupted) {
          if (!this.last(item.id, "abort_requested")) {
            this.event(item.id, "abort_requested", { replacement: newer?.id ?? value.id });
          }
        }
      }
      const admission: Admission = JSON.parse(
        this.#db.prepare("SELECT record FROM admissions WHERE id=?").get(id)!.record as string,
      );
      this.#db.exec("COMMIT");
      if (!value.persistent && id === value.id) this.#temporary.set(id, value.input);
      return { ...admission, input: this.#temporary.get(id) ?? admission.input };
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
    const row = this.#db.prepare(`SELECT c.authority FROM capabilities c LEFT JOIN requests r ON r.id=c.request
      WHERE scope=? AND coalesce(json_type(r.facts,'$.abort_requested'),json_type(r.facts,'$.cancelled')) IS NULL`).get(
      scope,
    );
    if (!row) throw new Error("Capability scope unknown or revoked");
    const authority: Authority = JSON.parse(row.authority as string);
    if (authority.expires <= Date.now()) throw new Error("Capability scope expired");
    return authority;
  }

  catalog(scope: string, modality: string, value?: unknown): unknown {
    if (value !== undefined) {
      this.#db.prepare("UPDATE capabilities SET catalog=json_set(catalog,?,json(?)) WHERE scope=?")
        .run(`$.${modality}`, JSON.stringify(value), scope);
    }
    const row = this.#db.prepare("SELECT json_extract(catalog,?) value FROM capabilities WHERE scope=?").get(
      `$.${modality}`,
      scope,
    );
    return row?.value === null || !row ? undefined : JSON.parse(row.value as string);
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

  recover(): void {
    for (
      const row of this.#db.prepare(`SELECT id FROM requests WHERE is_open AND persistent=0
      AND json_type(facts,'$.started') IS NULL AND json_type(facts,'$.abort_requested') IS NULL`).all()
    ) {
      if (!this.#temporary.has(row.id as string)) {
        this.event(row.id as string, "failure", { code: "TemporaryInputLost", stage: "admission" });
      }
    }
  }

  open(): (Admission & { ready: boolean; abort: boolean; observationKey: string })[] {
    return this.#db.prepare(
      `SELECT record,ready,abort,observation_key FROM queue ORDER BY (json_type(source,'$.interrupts') IS 'array') DESC,
      length(json_extract(context,'$.message')),json_extract(context,'$.message'),sequence`,
    ).all().map((row) => {
      const admission: Admission = JSON.parse(row.record as string);
      return {
        ...admission,
        input: this.#temporary.get(admission.id) ?? admission.input,
        ready: !!row.ready,
        abort: !!row.abort,
        observationKey: row.observation_key as string,
      };
    });
  }

  known(messages: string[], context: InvocationContext): Set<string> {
    return new Set(
      this.#db.prepare(`WITH owned AS (
      SELECT id,json_extract(context,'$.message') message,persistent,facts FROM requests
      WHERE json_extract(context,'$.policy')=? AND json_extract(context,'$.member')=?
        AND coalesce(json_extract(facts,'$.thread_ready.channel'),json_extract(context,'$.channel'))=?)
      SELECT message FROM owned WHERE message IN (SELECT value FROM json_each(?)) AND (persistent=0 OR json_type(facts,'$.attached') IS NOT NULL)
      UNION SELECT json_extract(e.data,'$.message') FROM request_events e JOIN owned o ON o.id=e.request
        WHERE e.kind IN ('owned','delivery_ack') AND json_extract(e.data,'$.message') IN (SELECT value FROM json_each(?))`)
        .all(context.policy, context.member, context.channel, JSON.stringify(messages), JSON.stringify(messages)).map((
          row,
        ) => row.message as string),
    );
  }

  unattached(ids: string[]): (Admission & { input: string })[] {
    return this.#db.prepare(
      "SELECT record FROM admissions WHERE id IN (SELECT value FROM json_each(?)) AND persistent=1 AND json_type(facts,'$.attached') IS NULL",
    )
      .all(JSON.stringify(ids)).map((row) => JSON.parse(row.record as string));
  }

  cursor(source: string): string | undefined {
    return this.#db.prepare("SELECT message FROM cursors WHERE source=?").get(source)?.message as string | undefined;
  }

  advance(source: string, message: string): void {
    this.#db.prepare(
      `INSERT INTO cursors(source,message) VALUES(?,?) ON CONFLICT(source) DO UPDATE SET message=excluded.message
      WHERE length(excluded.message)>length(cursors.message) OR length(excluded.message)=length(cursors.message) AND excluded.message>cursors.message`,
    )
      .run(source, message);
  }
}
