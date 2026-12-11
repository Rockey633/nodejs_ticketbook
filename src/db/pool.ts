import { Pool, type PoolConfig, type QueryResult, type QueryResultRow } from 'pg';
import { env, isPlaceholderDatabaseUrl } from '../config/env.js';
import type { DbClient, DbPool } from './types.js';

function buildPoolConfig(databaseUrl: string): PoolConfig {
  const requiresSsl =
    databaseUrl.includes('neon.tech') ||
    databaseUrl.includes('sslmode=require') ||
    env.NODE_ENV === 'production';

  return {
    connectionString: databaseUrl,
    max: 10, // Serverless-friendly connection pool limit for Neon DB
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
    ssl: requiresSsl ? { rejectUnauthorized: false } : undefined,
  };
}

export function createNeonPool(databaseUrl: string = env.DATABASE_URL): DbPool {
  if (isPlaceholderDatabaseUrl(databaseUrl) && env.NODE_ENV !== 'test') {
    console.warn(
      '[DB] Warning: DATABASE_URL is using the placeholder value. Update .env with your Neon DB connection string.'
    );
  }

  const pool = new Pool(buildPoolConfig(databaseUrl));

  pool.on('error', (err) => {
    console.error('[DB] Unexpected idle client error:', err.message);
  });

  return {
    query<T extends QueryResultRow = QueryResultRow>(
      text: string,
      params?: unknown[]
    ): Promise<QueryResult<T>> {
      return pool.query<T>(text, params);
    },

    async withTransaction<T>(fn: (client: DbClient) => Promise<T>): Promise<T> {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const result = await fn(client);
        await client.query('COMMIT');
        return result;
      } catch (error) {
        try {
          await client.query('ROLLBACK');
        } catch (rollbackError) {
          console.error('[DB] Rollback error:', rollbackError);
        }
        throw error;
      } finally {
        client.release();
      }
    },

    async healthCheck(): Promise<boolean> {
      try {
        await pool.query('SELECT 1');
        return true;
      } catch {
        return false;
      }
    },

    async close(): Promise<void> {
      await pool.end();
    },
  };
}
