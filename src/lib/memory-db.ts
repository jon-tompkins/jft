/**
 * Memory database — SQLite-backed persistent memory for trading agents.
 * Direct adaptation of JFL's memory-db: stores journal entries, trade memories,
 * market observations, and strategy learnings with embedding search.
 */

import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'fs';
import { join, dirname } from 'path';

// sql.js types — loaded dynamically
type Database = any;
type SqlJsStatic = any;

export interface MemoryRecord {
  id: number;
  source_id: string;
  type: string;           // 'trade', 'signal', 'strategy', 'lesson', 'market', 'decision'
  title: string;
  content: string;
  tags: string[];
  asset?: string;
  ts: string;
  session: string;
  tfidf_tokens?: string;
  embedding?: Float32Array;
  metadata?: Record<string, unknown>;
}

export interface MemoryLink {
  from_id: number;
  to_id: number;
  relation: 'updates' | 'contradicts' | 'relates_to' | 'evolved_from' | 'invalidated_by';
}

export class MemoryDB {
  private db: Database | null = null;
  private dbPath: string;
  private dirty = false;

  constructor(projectRoot: string) {
    const jftDir = join(projectRoot, '.jft');
    if (!existsSync(jftDir)) mkdirSync(jftDir, { recursive: true });
    this.dbPath = join(jftDir, 'memory.db');
  }

  async init(): Promise<void> {
    const initSqlJs = (await import('sql.js')).default;
    const SQL: SqlJsStatic = await initSqlJs();

    if (existsSync(this.dbPath)) {
      const buffer = readFileSync(this.dbPath);
      this.db = new SQL.Database(buffer);
    } else {
      this.db = new SQL.Database();
    }

    this.createSchema();
  }

  private createSchema(): void {
    this.db!.run(`
      CREATE TABLE IF NOT EXISTS memories (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        source_id TEXT UNIQUE,
        type TEXT NOT NULL,
        title TEXT NOT NULL,
        content TEXT NOT NULL,
        asset TEXT,
        ts TEXT NOT NULL,
        session TEXT NOT NULL,
        tfidf_tokens TEXT,
        embedding BLOB,
        metadata TEXT,
        created_at TEXT DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS tags (
        memory_id INTEGER,
        tag TEXT,
        FOREIGN KEY (memory_id) REFERENCES memories(id)
      );

      CREATE TABLE IF NOT EXISTS links (
        from_id INTEGER,
        to_id INTEGER,
        relation TEXT,
        FOREIGN KEY (from_id) REFERENCES memories(id),
        FOREIGN KEY (to_id) REFERENCES memories(id)
      );

      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_memories_type ON memories(type);
      CREATE INDEX IF NOT EXISTS idx_memories_asset ON memories(asset);
      CREATE INDEX IF NOT EXISTS idx_memories_ts ON memories(ts);
      CREATE INDEX IF NOT EXISTS idx_tags_tag ON tags(tag);
    `);
  }

  /** Insert or update a memory record */
  upsert(record: Omit<MemoryRecord, 'id'>): number {
    const existing = this.db!.exec(
      `SELECT id FROM memories WHERE source_id = ?`,
      [record.source_id]
    );

    if (existing.length > 0 && existing[0].values.length > 0) {
      const id = existing[0].values[0][0] as number;
      this.db!.run(
        `UPDATE memories SET type=?, title=?, content=?, asset=?, ts=?, session=?,
         tfidf_tokens=?, embedding=?, metadata=? WHERE id=?`,
        [
          record.type, record.title, record.content, record.asset ?? null,
          record.ts, record.session, record.tfidf_tokens ?? null,
          record.embedding ? Buffer.from(record.embedding.buffer) : null,
          record.metadata ? JSON.stringify(record.metadata) : null,
          id,
        ]
      );
      this.dirty = true;
      return id;
    }

    this.db!.run(
      `INSERT INTO memories (source_id, type, title, content, asset, ts, session,
       tfidf_tokens, embedding, metadata) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        record.source_id, record.type, record.title, record.content,
        record.asset ?? null, record.ts, record.session,
        record.tfidf_tokens ?? null,
        record.embedding ? Buffer.from(record.embedding.buffer) : null,
        record.metadata ? JSON.stringify(record.metadata) : null,
      ]
    );

    const idResult = this.db!.exec(`SELECT last_insert_rowid()`);
    const id = idResult[0].values[0][0] as number;

    // Insert tags
    for (const tag of record.tags) {
      this.db!.run(`INSERT INTO tags (memory_id, tag) VALUES (?, ?)`, [id, tag]);
    }

    this.dirty = true;
    return id;
  }

  /** Add a link between two memories */
  addLink(link: MemoryLink): void {
    this.db!.run(
      `INSERT INTO links (from_id, to_id, relation) VALUES (?, ?, ?)`,
      [link.from_id, link.to_id, link.relation]
    );
    this.dirty = true;
  }

  /** Get all memories of a type, optionally filtered by asset */
  getByType(type: string, asset?: string, limit = 50): MemoryRecord[] {
    let sql = `SELECT * FROM memories WHERE type = ?`;
    const params: unknown[] = [type];

    if (asset) {
      sql += ` AND asset = ?`;
      params.push(asset);
    }
    sql += ` ORDER BY ts DESC LIMIT ?`;
    params.push(limit);

    return this.queryToRecords(sql, params);
  }

  /** Get all memories, most recent first */
  getAll(limit = 100): MemoryRecord[] {
    return this.queryToRecords(
      `SELECT * FROM memories ORDER BY ts DESC LIMIT ?`,
      [limit]
    );
  }

  /** Get memories without embeddings (for backfill) */
  getWithoutEmbeddings(limit = 50): MemoryRecord[] {
    return this.queryToRecords(
      `SELECT * FROM memories WHERE embedding IS NULL ORDER BY ts DESC LIMIT ?`,
      [limit]
    );
  }

  /** Get memory count and stats */
  stats(): { total: number; byType: Record<string, number>; byAsset: Record<string, number> } {
    const total = this.db!.exec(`SELECT COUNT(*) FROM memories`)[0].values[0][0] as number;

    const byType: Record<string, number> = {};
    const typeRows = this.db!.exec(`SELECT type, COUNT(*) FROM memories GROUP BY type`);
    if (typeRows.length > 0) {
      for (const row of typeRows[0].values) {
        byType[row[0] as string] = row[1] as number;
      }
    }

    const byAsset: Record<string, number> = {};
    const assetRows = this.db!.exec(
      `SELECT asset, COUNT(*) FROM memories WHERE asset IS NOT NULL GROUP BY asset`
    );
    if (assetRows.length > 0) {
      for (const row of assetRows[0].values) {
        byAsset[row[0] as string] = row[1] as number;
      }
    }

    return { total, byType, byAsset };
  }

  /** Persist to disk */
  save(): void {
    if (!this.dirty || !this.db) return;
    const data = this.db.export();
    const dir = dirname(this.dbPath);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    writeFileSync(this.dbPath, Buffer.from(data));
    this.dirty = false;
  }

  /** Close and save */
  close(): void {
    this.save();
    this.db?.close();
    this.db = null;
  }

  private queryToRecords(sql: string, params: unknown[]): MemoryRecord[] {
    const result = this.db!.exec(sql, params);
    if (result.length === 0) return [];

    const columns = result[0].columns;
    return result[0].values.map((row: unknown[]) => {
      const obj: Record<string, unknown> = {};
      columns.forEach((col: string, i: number) => {
        obj[col] = row[i];
      });

      return {
        id: obj.id as number,
        source_id: obj.source_id as string,
        type: obj.type as string,
        title: obj.title as string,
        content: obj.content as string,
        asset: obj.asset as string | undefined,
        ts: obj.ts as string,
        session: obj.session as string,
        tfidf_tokens: obj.tfidf_tokens as string | undefined,
        embedding: obj.embedding
          ? new Float32Array((obj.embedding as Buffer).buffer)
          : undefined,
        tags: [],  // Loaded separately if needed
        metadata: obj.metadata ? JSON.parse(obj.metadata as string) : undefined,
      };
    });
  }
}
