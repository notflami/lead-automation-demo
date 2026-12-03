import "server-only";
import postgres from "postgres";
import type { TransactionSql } from "postgres";
import { after } from "next/server";
import { env } from "./env";

type Sql = ReturnType<typeof postgres>;

/**
 * Personal data must be encrypted in transit: require TLS for every remote database
 * unless the connection string says otherwise (?sslmode=...). Local/Docker hosts stay plain.
 */
export function sslFor(url: string): "require" | false | undefined {
  if (/[?&]sslmode=/i.test(url)) return undefined; // respect the explicit setting
  let host = "";
  try {
    host = new URL(url).hostname;
  } catch {
    return "require";
  }
  return ["localhost", "127.0.0.1", "::1", "db", "postgres"].includes(host) ? false : "require";
}
const g = globalThis as unknown as { __sql?: Sql; __sqlUsedAt?: number };

/**
 * Serverless hosts (Vercel) pause the function between requests. A database connection left open
 * during a pause can silently die, and the next request then waits on it for minutes instead of
 * failing: the site seems to "stop responding".
 *
 * Two protections:
 * 1. Idle connections are closed after IDLE_SECONDS, and each request keeps the function alive
 *    slightly longer than that (via `after`), so normally nothing stale survives a pause.
 * 2. If that did not work (the pause came first), the wall clock shows it: when the pool has not been
 *    used for STALE_MS, its connections are never reused. A fresh pool is opened instead, and the old
 *    one is closed in the background (queries still running on it may finish).
 */
const IDLE_SECONDS = 2;
const STALE_MS = 4000;

function keepAliveUntilIdle() {
  try {
    after(() => new Promise((resolve) => setTimeout(resolve, IDLE_SECONDS * 1000 + 500)));
  } catch {
    // Outside a request (e.g. scripts): nothing to keep alive.
  }
}

function openPool(): Sql {
  return postgres(env.databaseUrl, {
    max: Number(process.env.DATABASE_POOL_MAX || 5),
    prepare: false, // compatible with transaction poolers (Supabase :6543, PgBouncer)
    idle_timeout: IDLE_SECONDS,
    max_lifetime: 60,
    connect_timeout: 10,
    // Supabase's pooler (Supavisor, port 6543) can hang on several queries sent at once on one
    // connection: the answers never arrive. One query at a time per connection avoids that.
    max_pipeline: 1,
    // Backstop: a query that gets no answer (dead connection, stuck pooler) fails after 25 s and the
    // pool reconnects, instead of the page loading until Vercel kills it after 300 s.
    // Longer than lock_timeout (15 s), so waiting for the booking lock still works.
    query_timeout: 25,
    cancel_timeout: 5,
    onnotice: () => {},
    ssl: sslFor(env.databaseUrl),
  });
}

/** Shared connection pool (reused across hot reloads in development). */
export function db(): Sql {
  keepAliveUntilIdle();
  const now = Date.now();
  if (g.__sql && now - (g.__sqlUsedAt ?? now) > STALE_MS) {
    const old = g.__sql;
    g.__sql = undefined;
    old.end({ timeout: 30 }).catch(() => {});
  }
  if (!g.__sql) g.__sql = openPool();
  g.__sqlUsedAt = now;
  return g.__sql;
}

/**
 * A transaction that can never block the database for long: waiting for a lock gives up after 15 s,
 * and if the server process freezes mid-transaction (serverless), Postgres ends it after 20 s and
 * releases its locks instead of keeping them until the connection dies.
 */
export function transaction<T>(fn: (tx: TransactionSql) => Promise<T>): Promise<T> {
  return db().begin(async (tx) => {
    await tx`set local lock_timeout = '15s'`;
    await tx`set local idle_in_transaction_session_timeout = '20s'`;
    return fn(tx);
  }) as Promise<T>;
}
