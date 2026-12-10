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

  constructor(dbPath: string) {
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

  close(): void {
    this.db.close();
  }
}
