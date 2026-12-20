import pg from "pg";
import { readFile } from "node:fs/promises";
import type { Binding } from "../types/domain.js";
export type Query = Pick<pg.PoolClient, "query">;
export class Database {
  constructor(public pool: pg.Pool) {}
  static connect(url: string) {
    return new Database(
      new pg.Pool({
        connectionString: url,
        max: 8,
        connectionTimeoutMillis: 5000,
        statement_timeout: 15000,
      }),
    );
  }
  async migrate() {
    const c = await this.pool.connect();
    try {
      await c.query("BEGIN");
      await c.query("SELECT pg_advisory_xact_lock(137001)");
      const r = await c.query("SELECT to_regclass('schema_migrations') as t");
      if (!r.rows[0].t)
        await c.query(
          await readFile(
            new URL("../../migrations/001_initial.sql", import.meta.url),
            "utf8",
          ).catch(() => readFile("migrations/001_initial.sql", "utf8")),
        );
      await c.query("COMMIT");
    } catch (e) {
      await c.query("ROLLBACK");
      throw e;
    } finally {
      c.release();
    }
  }
  async tx<T>(f: (q: Query) => Promise<T>): Promise<T> {
    const c = await this.pool.connect();
    try {
      await c.query("BEGIN");
      await c.query("SELECT pg_advisory_xact_lock(137002)");
      const v = await f(c);
      await c.query("COMMIT");
      return v;
    } catch (e) {
      await c.query("ROLLBACK");
      throw e;
    } finally {
      c.release();
    }
  }
  async binding(q: Query = this.pool): Promise<Binding | undefined> {
    return (
      await q.query<Binding>("SELECT * FROM owner_bindings WHERE id='owner'")
    ).rows[0];
  }
  async audit(decision: string, ref?: string, q: Query = this.pool) {
    await q.query(
      "INSERT INTO audit_log(decision,correlation_id) VALUES($1,$2)",
      [decision, ref ?? null],
    );
  }
  async close() {
    await this.pool.end();
  }
}
