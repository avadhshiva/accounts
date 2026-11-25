import { Pool, type PoolClient, type QueryResultRow } from "pg";

let pool: Pool | null = null;

/** Max time to wait for a database connection (10s: generous for a pooler cold start, still finite). */
export const DB_CONNECTION_TIMEOUT_MS = 10_000;

export type StorageBackend = "postgres" | "json";

/**
 * Production requires DATABASE_URL: the JSON file store is never used at runtime in production
 * (it is wiped on every Render deploy/restart and is not safe for concurrent writes).
 * Dev/test may set STORAGE_BACKEND=json explicitly. `next build` is exempt because the build
 * only imports modules (CI builds with JSON storage and no database).
 */
export function getStorageBackend(): StorageBackend {
  if (process.env.DATABASE_URL) return "postgres";
  const isProduction = process.env.NODE_ENV === "production";
  const isBuild = process.env.NEXT_PHASE === "phase-production-build";
  if (process.env.STORAGE_BACKEND === "json") {
    if (isProduction && !isBuild) {
      throw new Error(
        "STORAGE_BACKEND=json is not allowed in production. Set DATABASE_URL (PostgreSQL/Supabase).",
      );
    }
    return "json";
  }
  if (isProduction) {
    throw new Error("DATABASE_URL is required in production. Configure PostgreSQL on Render.");
  }
  throw new Error(
    "No database configured. Set DATABASE_URL (PostgreSQL/Supabase) or STORAGE_BACKEND=json for local JSON dev only.",
  );
}

export function isPostgres(): boolean {
  return getStorageBackend() === "postgres";
}

function sslConfig() {
  if (process.env.PGSSLMODE === "disable") return undefined;
  // Supabase and most managed Postgres require SSL in production
  return { rejectUnauthorized: false };
}

export function getPool(): Pool {
  if (!pool) {
    const url = process.env.DATABASE_URL;
    if (!url) {
      throw new Error("DATABASE_URL is not set");
    }
    pool = new Pool({
      connectionString: url,
      ssl: sslConfig(),
      max: 10,
      // Finite 10s timeout (DB_CONNECTION_TIMEOUT_MS). It applies to BOTH (a) opening a connection
      // to an unreachable database, which also bounds the start-time `db:migrate` so an outage
      // fails the deploy/start instead of stalling it, and (b) a request waiting for a free pooled
      // connection when all `max` connections are busy: that request errors after 10s instead of
      // waiting indefinitely.
      connectionTimeoutMillis: DB_CONNECTION_TIMEOUT_MS,
    });
  }
  return pool;
}

export async function withClient<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await getPool().connect();
  try {
    return await fn(client);
  } finally {
    client.release();
  }
}

export async function query<T extends QueryResultRow = QueryResultRow>(
  text: string,
  params?: unknown[],
) {
  return getPool().query<T>(text, params);
}

export async function closePool() {
  if (pool) {
    await pool.end();
    pool = null;
  }
}
