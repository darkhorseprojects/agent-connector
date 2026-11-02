import { DatabaseSync, type SQLTagStore } from "node:sqlite";
import { AgentError } from "@darkhorseprojects/portable-agents";
import { AllowedMentionsTypes } from "discord-api-types/v10";
import { type Diagnostic, formatDiagnostic } from "./agent.ts";
import type { API } from "@discordjs/core/http-only";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { type InvocationContext, type Overrides, type parseConfig } from "./config.ts";
import { selectPolicy } from "./route.ts";
import { render } from "./discord/renderer.ts";
import { z } from "zod";

const Id = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const Admission = z.strictObject({
  type: z.literal("admission"),
  run: Id,
  branch: Id,
  request: z.string().min(1),
  persist: z.boolean(),
});

type Facts = Partial<{
  preparation_started: Record<string, never>;
  invocation_attempted: Record<string, never>;
  application_accepted: { run: number; branch: number };
  abort_requested: { replacement?: string; member?: string };
  cancelled: { run?: number; state?: "cancelled" | "completed" };
  delivered: Record<string, never>;
  observation_detached: Record<string, never>;
  observation_resumed: Record<string, never>;
  failure: { stage?: string; branch?: number; code?: string };
  thread_attempt: Record<string, never>;
  thread_ready: { channel: string };
  diagnostic: { code: string; level: string };
  delivery_ack: { key: string; message: string; sequence?: number };
}>;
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
  presentation?: { agent: string; request: string; branch: number; kind: string; event: number; sequence?: number };
};

export class Store {
  readonly #sql: SQLTagStore;
  readonly #temporary = new Map<string, string>();

  constructor(readonly config: ReturnType<typeof parseConfig>) {
    const state = join(config.directory, ".agc");
    Deno.mkdirSync(state, { recursive: true, mode: 0o700 });
    const path = join(state, "requests.db");
    const db = new DatabaseSync(path);
    this.#sql = db.createTagStore();
    try {
      if (Deno.build.os !== "windows") Deno.chmodSync(path, 0o600);
      db.exec("PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON");
      const version = Number(this.#sql.get`PRAGMA user_version`!.user_version);
      if (![0, 1].includes(version)) {
        throw new Error("incompatible Connector ledger; preserve it and provision a fresh deployment");
      }
      if (version === 0) {
        db.exec("BEGIN IMMEDIATE");
        if (Number(this.#sql.get`PRAGMA user_version`!.user_version) === 0) {
          db.exec(`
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
        id INTEGER PRIMARY KEY, request TEXT NOT NULL REFERENCES requests(id),kind TEXT NOT NULL,
        data TEXT NOT NULL CHECK(json_valid(data)),
        key TEXT GENERATED ALWAYS AS (json_extract(data,'$.key')) VIRTUAL,
        message TEXT GENERATED ALWAYS AS (json_extract(data,'$.message')) VIRTUAL,
        created_at TEXT NOT NULL DEFAULT(strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      ) STRICT;
      CREATE TRIGGER immutable_events_update BEFORE UPDATE ON request_events BEGIN SELECT raise(ABORT,'immutable request events'); END;
      CREATE TRIGGER immutable_events_delete BEFORE DELETE ON request_events BEGIN SELECT raise(ABORT,'immutable request events'); END;
      CREATE INDEX events_by_request ON request_events(request,kind,id);
      CREATE UNIQUE INDEX delivery_intent ON request_events(request,key) WHERE kind='delivery_attempt';
      CREATE UNIQUE INDEX delivery_receipt ON request_events(request,key) WHERE kind='delivery_ack';
      CREATE INDEX delivery_message ON request_events(message) WHERE kind='delivery_ack';
      CREATE TABLE sending(id INTEGER PRIMARY KEY REFERENCES request_events(id),expires INTEGER NOT NULL) STRICT;
      CREATE VIEW deliveries AS SELECT d.id,d.request,d.key,d.data,a.message,s.expires,
        r.is_open AND json_type(r.facts,'$.abort_requested') IS NULL available
        FROM request_events d JOIN requests r ON r.id=d.request
        LEFT JOIN request_events a ON a.request=d.request AND a.kind='delivery_ack' AND a.key=d.key
        LEFT JOIN sending s ON s.id=d.id WHERE d.kind='delivery_attempt';
      CREATE TRIGGER project_event AFTER INSERT ON request_events
        WHEN new.kind NOT IN ('delivery_attempt','delivery_ack','diagnostic') BEGIN
        UPDATE requests SET facts=json_set(facts,'$.'||new.kind,
          json(CASE WHEN new.kind IN ('delivered','failure') THEN '{}' ELSE new.data END)) WHERE id=new.request;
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
      PRAGMA user_version=1;`);
        }
        db.exec("COMMIT");
      }
      if (!this.#sql.get`SELECT name FROM pragma_table_xinfo('request_events') WHERE name='key'`) {
        throw new Error("incompatible Connector layout; preserve it and provision a fresh deployment");
      }
      db.exec(`CREATE TEMP TRIGGER reserve_delivery AFTER INSERT ON main.request_events
        WHEN new.kind='delivery_attempt' BEGIN
        INSERT INTO sending(id,expires) VALUES(new.id,
          CAST(unixepoch('subsec')*1000 AS INTEGER)+${config.limits.stop_ms}); END;`);
    } catch (error) {
      db.close();
      throw error;
    }
  }

  [Symbol.dispose](): void {
    this.#sql.db.close();
  }

  admit({ id = crypto.randomUUID(), context, input, source, overrides = {} }: {
    id?: string;
    context: InvocationContext;
    input: Record<string, unknown>;
    source: Request["source"];
    overrides?: Overrides;
  }, key: string): string {
    const persistent = input.persist !== false;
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
    const inserted = this.#sql.get`INSERT INTO requests(id,input_key,admission,input)
      SELECT ${id},${key},${JSON.stringify(snapshot)},${persistent ? bytes : null}
      WHERE (SELECT count(*) FROM request_rows WHERE is_open
        AND json_type(facts,'$.invocation_attempted') IS NULL
        AND NOT (${Number(source.replace)} AND replacing AND policy=${context.policy}
          AND member=${context.member} AND channel=${context.channel}))<${this.config.limits.pending_requests}
      ON CONFLICT(input_key) DO NOTHING RETURNING id`;
    const admitted = inserted?.id ?? this.#sql.get`SELECT id FROM requests WHERE input_key=${key}`?.id;
    if (typeof admitted !== "string") throw new Error("Queue capacity exceeded; request rejected.");
    if (!persistent && inserted) this.#temporary.set(admitted, bytes);
    return admitted;
  }

  authorize(id: string, active = true): Request {
    const request = this.request(id);
    if (
      !request ||
      !request.facts.abort_requested && request.grantExpiresAt !== null && request.grantExpiresAt <= Date.now() ||
      active && (!request.facts.invocation_attempted || request.facts.abort_requested ||
          request.facts.delivered || request.facts.cancelled || request.facts.failure)
    ) {
      throw new Error("Request authority expired or revoked");
    }
    const policy = this.config.agents[request.context.policy];
    const context = this.context(request);
    if (
      !policy || policy.deployment !== request.deployment ||
      selectPolicy(this.config, context).policy !== request.context.policy ||
      request.source.view === "user" && !request.facts.abort_requested && !policy.user?.members.includes(context.member)
    ) {
      throw new Error("Request authority changed");
    }
    return { ...request, context };
  }

  event<K extends keyof Facts>(
    request: string,
    kind: K,
    data?: NonNullable<Facts[K]>,
    payload?: Partial<Diagnostic>,
  ): void {
    const bytes = JSON.stringify(data ?? {});
    const retain = Number(!(data && "persistent" in data && data.persistent === false));
    const result = this.#sql.run`INSERT INTO request_events(request,kind,data)
      SELECT id,${kind},CASE WHEN persistent=1 AND ${retain} THEN json_patch(${bytes},${JSON.stringify(payload ?? {})})
        ELSE ${bytes} END FROM requests WHERE id=${request}`;
    if (!result.changes) throw new Error("Request unavailable");
    if (["delivered", "cancelled", "failure"].includes(kind)) this.#temporary.delete(request);
  }

  last<T>(request: string, kind: string): T | undefined {
    const row = this.#sql
      .get`SELECT data FROM request_events WHERE request=${request} AND kind=${kind} ORDER BY id DESC LIMIT 1`;
    return row && JSON.parse(row.data as string) as T;
  }

  sequence(request: string): number {
    return Number(
      this.#sql.get`SELECT coalesce(max(json_extract(data,'$.sequence')),0) sequence
      FROM request_events WHERE request=${request} AND kind='delivery_ack'`!.sequence,
    );
  }

  owns(request: string, message: string): boolean {
    return !!this.#sql
      .get`SELECT id FROM request_events WHERE kind='delivery_ack' AND message=${message} AND request=${request}`;
  }

  async present(
    request: string,
    values: readonly unknown[],
    channel: string,
    api: API,
    signal: AbortSignal,
  ): Promise<void> {
    for (const value of values) {
      if (value && typeof value === "object" && "type" in value && value.type === "admission") {
        const receipt = Admission.parse(value);
        const accepted = this.last<{ run: number; branch: number }>(request, "application_accepted");
        if (
          receipt.request !== request || receipt.persist !== this.request(request)?.persistent ||
          accepted && (receipt.run !== accepted.run || receipt.branch !== accepted.branch)
        ) throw new AgentError("InvalidAdmission", "execution admission changed");
        if (!accepted) this.event(request, "application_accepted", { run: receipt.run, branch: receipt.branch });
        continue;
      }
      const { frame, messages: parts } = render(value);
      if (frame.diagnostic && Deno.args.includes("--debug")) {
        console.error(formatDiagnostic(frame.diagnostic, request, `event #${frame.sequence}`));
      }
      const accepted = this.last<{ run: number; branch: number }>(request, "application_accepted");
      if (
        !accepted || frame.request !== request || accepted.run !== frame.run ||
        accepted.branch !== frame.branch && (frame.caller === null || frame.caller.agent !== frame.agent)
      ) {
        throw new AgentError("InvalidPresentation", "execution changed", undefined, { accepted, frame });
      }
      await this.deliver(request, parts, channel, api, signal);
    }
  }

  async deliver(
    request: string,
    messages: readonly Delivery[],
    channel: string,
    api: API,
    signal: AbortSignal,
  ): Promise<string[]> {
    const receipts: string[] = [];
    for (const message of messages) {
      signal.throwIfAborted();
      let row = this.#sql.get`SELECT * FROM deliveries WHERE request=${request} AND key=${message.key}`;
      const maximum = this.config.limits.output_messages;
      const reserved = row ? undefined : this.#sql.get`INSERT INTO request_events(request,kind,data)
        SELECT r.id,'delivery_attempt',CASE WHEN persistent=1 AND json_extract(d.value,'$.persistent')
          THEN json(d.value) ELSE json_remove(d.value,'$.content') END
        FROM requests r,json_each(${JSON.stringify([{ ...message, channel }])}) d
        WHERE r.id=${request} AND is_open AND json_type(facts,'$.abort_requested') IS NULL
          AND (${maximum}=0 OR (SELECT count(*) FROM request_events WHERE request=${request} AND kind='delivery_attempt')<${maximum})
        ON CONFLICT DO NOTHING RETURNING id`;
      row ??= this.#sql.get`SELECT * FROM deliveries WHERE request=${request} AND key=${message.key}`;
      if (!row) {
        const available = this.#sql
          .get`SELECT is_open AND json_type(facts,'$.abort_requested') IS NULL available FROM requests WHERE id=${request}`
          ?.available;
        throw new AgentError(
          available ? "OutputMessageLimit" : "RequestClosed",
          available ? `output_messages=${maximum} exhausted; set 0 for unlimited` : "Request closed",
        );
      }
      const id = row.id;
      const heartbeat = reserved && setInterval(() => {
        this.#sql.run`UPDATE sending SET expires=${Date.now() + this.config.limits.stop_ms} WHERE id=${id}`;
      }, Math.max(1, Math.floor(this.config.limits.stop_ms / 3)));
      try {
        while (true) {
          signal.throwIfAborted();
          if (row.message) {
            receipts.push(row.message as string);
            break;
          }
          if (!row.available) throw new Error("Observation interrupted before delivery");
          if (!reserved) {
            if (row.expires === null || Number(row.expires) <= Date.now()) {
              throw new Error(`AMBIGUOUS delivery ${message.key}; inspect before resending`);
            }
            await setTimeout(Math.min(100, this.config.limits.stop_ms), undefined, { signal });
            row = this.#sql.get`SELECT * FROM deliveries WHERE request=${request} AND key=${message.key}`!;
            continue;
          }
          const sent = await api.channels.createMessage(channel, {
            content: message.content,
            allowed_mentions: { parse: message.mentions ? [AllowedMentionsTypes.User] : [] },
          }, { signal });
          this.event(request, "delivery_ack", {
            key: message.key,
            message: sent.id,
            sequence: message.presentation?.sequence,
          });
          receipts.push(sent.id);
          break;
        }
      } finally {
        if (reserved) {
          clearInterval(heartbeat);
          this.#sql.run`DELETE FROM sending WHERE id=${id}`;
        }
      }
    }
    return receipts;
  }

  recover(): void {
    this.#sql.run`INSERT INTO request_events(request,kind,data)
      SELECT id,'failure',json_object('code','TemporaryInputLost','stage','admission') FROM requests
      WHERE is_open AND persistent=0 AND json_type(facts,'$.invocation_attempted') IS NULL
        AND json_type(facts,'$.abort_requested') IS NULL`;
    this.#sql.run`INSERT INTO request_events(request,kind,data)
      SELECT id,'failure',json_object('code','PreparationInterrupted','stage','preparation') FROM requests
      WHERE is_open AND json_type(context,'$.caller') IS NULL
        AND json_type(facts,'$.preparation_started') IS NOT NULL
        AND json_type(facts,'$.invocation_attempted') IS NULL
        AND json_type(facts,'$.abort_requested') IS NULL`;
  }

  request(id: string): Request | undefined {
    const row = this.#sql.get`SELECT record FROM request_rows WHERE id=${id}`;
    if (!row) return;
    const request: Request = JSON.parse(row.record as string);
    return { ...request, input: this.#temporary.get(id) ?? request.input };
  }

  context(request: Request) {
    return {
      ...request.context,
      channel: request.facts.thread_ready?.channel ?? request.context.channel,
      parent: request.source.createThread ? request.context.channel : request.context.parent,
    };
  }

  prepare(id: string): boolean {
    return !!this.#sql.get`INSERT INTO request_events(request,kind,data)
      SELECT id,'preparation_started','{}' FROM requests WHERE id=${id} AND is_open
        AND json_type(facts,'$.preparation_started') IS NULL
        AND json_type(facts,'$.abort_requested') IS NULL RETURNING id`;
  }

  open(
    context?: Pick<InvocationContext, "policy" | "member" | "channel">,
  ): (Request & { ready: boolean; abort: boolean; detached: boolean; observationKey: string })[] {
    return this.#sql.all`WITH pending AS (
      SELECT * FROM request_rows WHERE is_open AND json_type(context,'$.caller') IS NULL
        OR abort AND json_type(facts,'$.cancelled') IS NULL
    ) SELECT record,abort,id||iif(abort,':abort','') observation_key,
      (SELECT kind FROM request_events WHERE request=r.id AND kind IN ('observation_detached','observation_resumed') ORDER BY id DESC LIMIT 1)='observation_detached' detached,
      CASE WHEN abort THEN (SELECT kind FROM request_events
        WHERE request=r.id AND kind IN ('abort_requested','failure') ORDER BY id DESC LIMIT 1)='abort_requested'
      ELSE (json_type(facts,'$.preparation_started') IS NULL OR json_type(facts,'$.invocation_attempted') IS NOT NULL)
        AND (SELECT kind FROM request_events WHERE request=r.id AND kind IN ('observation_detached','observation_resumed') ORDER BY id DESC LIMIT 1) IS NOT 'observation_detached' AND NOT EXISTS(SELECT 1 FROM pending b WHERE b.abort
        AND b.policy=r.policy AND b.member=r.member AND (b.channel=r.channel OR b.destination=r.channel)) END ready
      FROM pending r WHERE ${context?.policy ?? null} IS NULL OR policy=${context?.policy ?? null}
        AND member=${context?.member ?? null} AND (channel=${context?.channel ?? null} OR destination=${
      context?.channel ?? null
    })
      ORDER BY replacing DESC,sequence`.map((row) => {
      const request: Request = JSON.parse(row.record as string);
      return {
        ...request,
        input: this.#temporary.get(request.id) ?? request.input,
        ready: !!row.ready,
        abort: !!row.abort,
        detached: !!row.detached,
        observationKey: row.observation_key as string,
      };
    });
  }

  provenance(messages: readonly string[], peers: readonly string[] = []): Map<string, Record<string, unknown>> {
    const result = new Map<string, Record<string, unknown>>();
    if (!messages.length) return result;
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
      using peer = directory === this.config.directory ? null : new DatabaseSync(path, { readOnly: true });
      const sql = peer?.createTagStore() ?? this.#sql;
      for (
        const row of sql.all`SELECT a.message,json_extract(d.data,'$.presentation') presentation
        FROM request_events a JOIN request_events d ON d.request=a.request AND d.kind='delivery_attempt' AND d.key=a.key
        WHERE a.kind='delivery_ack' AND a.message IN (SELECT value FROM json_each(${JSON.stringify(messages)}))`
      ) {
        if (!result.has(row.message as string)) {
          result.set(
            row.message as string,
            row.presentation ? JSON.parse(row.presentation as string) : { kind: "capability", agent: directory },
          );
        }
      }
    }
    return result;
  }

  known(messages: string[], context: InvocationContext): Set<string> {
    const rows = this.#sql.all`WITH owned AS (
      SELECT id,message,persistent,facts FROM request_rows
      WHERE persistent=0 OR policy=${context.policy} AND member=${context.member} AND destination=${context.channel})
      SELECT message FROM owned WHERE message IN (SELECT value FROM json_each(${JSON.stringify(messages)}))
        AND (persistent=0 OR json_type(facts,'$.application_accepted') IS NOT NULL)
      UNION SELECT message FROM deliveries WHERE (request IN (SELECT id FROM owned) OR json_extract(data,'$.persistent')=0)
        AND message IN (SELECT value FROM json_each(${JSON.stringify(messages)}))`;
    return new Set(rows.map((row) => row.message as string));
  }

  unattached(request: string): (Request & { input: string })[] {
    return this.#sql.all`WITH RECURSIVE previous(id) AS (
      SELECT id FROM requests WHERE json_extract(facts,'$.abort_requested.replacement')=${request} UNION
      SELECT r.id FROM requests r JOIN previous p ON json_extract(r.facts,'$.abort_requested.replacement')=p.id
    ) SELECT record FROM request_rows WHERE id IN previous
      AND persistent=1 AND json_type(facts,'$.application_accepted') IS NULL`.map((row) =>
      JSON.parse(row.record as string)
    );
  }

  cursor(source: string): string | undefined {
    return this.#sql.get`SELECT message FROM cursors WHERE source=${source}`?.message as string | undefined;
  }

  advance(source: string, message: string): void {
    this.#sql.run`INSERT INTO cursors(source,message) VALUES(${source},${message})
      ON CONFLICT(source) DO UPDATE SET message=excluded.message
      WHERE length(excluded.message)>length(cursors.message) OR length(excluded.message)=length(cursors.message) AND excluded.message>cursors.message`;
  }
}
