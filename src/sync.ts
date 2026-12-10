import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

export const SYNC_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS sync (
  source      TEXT NOT NULL,
  destination TEXT NOT NULL,
  cursor      TEXT NOT NULL,
  updated_at  INTEGER NOT NULL,
  PRIMARY KEY (source, destination)
);
`;

export type SyncRow = {
  source: string;
  destination: string;
  cursor: string;
  updated_at: number;
};

export class SyncStore {
  private readonly db: DatabaseSync;
  private readonly locks = new Map<string, Promise<void>>();

  constructor(dbPath: string) {
    if (dbPath !== ":memory:") {
      Deno.mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec(SYNC_SCHEMA_SQL);
  }

  getCursor(source: string, destination: string): string | null {
    const stmt = this.db.prepare(
      "SELECT cursor FROM sync WHERE source = ? AND destination = ?",
    );
    const row = stmt.get(source, destination) as { cursor?: string } | undefined;
    return row?.cursor ?? null;
  }

  setCursor(source: string, destination: string, cursor: string): void {
    const stmt = this.db.prepare(`
      INSERT INTO sync (source, destination, cursor, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(source, destination)
      DO UPDATE SET cursor = excluded.cursor, updated_at = excluded.updated_at
    `);
    stmt.run(source, destination, cursor, Date.now());
  }

  listAll(): SyncRow[] {
    const stmt = this.db.prepare(
      "SELECT source, destination, cursor, updated_at FROM sync ORDER BY updated_at DESC",
    );
    return stmt.all() as SyncRow[];
  }

  // Serialize sync/admission operations per (source, destination) pair.
  withLock<T>(source: string, destination: string, fn: () => Promise<T>): Promise<T> {
    const key = `${source}\0${destination}`;
    const prev = this.locks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((r) => {
      release = r;
    });
    const chained = prev.then(() => next);
    this.locks.set(key, chained);

    return prev.then(fn).finally(() => {
      release();
      if (this.locks.get(key) === chained) {
        this.locks.delete(key);
      }
    });
  }

  close(): void {
    this.db.close();
  }
}
