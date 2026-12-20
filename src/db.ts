import { Pool, PoolClient } from "pg";

export const pool = new Pool({
  connectionString:
    process.env.DATABASE_URL ||
    "postgres://postgres:concert@127.0.0.1:5432/postgres",
  max: 12,
  idleTimeoutMillis: 10000,
});

export async function transaction<T>(
  work: (db: PoolClient) => Promise<T>,
): Promise<T> {
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    const result = await work(db);
    await db.query("COMMIT");
    return result;
  } catch (e) {
    await db.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    db.release();
  }
}

// Shared by inventory writers, including the two worker processes.
export async function lockEvent(db: PoolClient) {
  await db.query("SELECT pg_advisory_xact_lock(72027,1)");
}
