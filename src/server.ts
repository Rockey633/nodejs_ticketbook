import { env, isPlaceholderDatabaseUrl } from './config/env.js';
import { createNeonPool } from './db/pool.js';
import { InMemoryPostgresPool } from './db/inMemoryPool.js';
import { seedDatabase } from './db/seed.js';
import type { DbPool } from './db/types.js';
import { createApp } from './app.js';

async function bootstrap() {
  const usingDemoFallback = isPlaceholderDatabaseUrl(env.DATABASE_URL);
  const db: DbPool = usingDemoFallback ? new InMemoryPostgresPool() : createNeonPool();

  if (usingDemoFallback) {
    console.log(
      '[DB] Placeholder DATABASE_URL detected -> running with in-memory demo DB (seeded automatically).'
    );
    console.log(
      '[DB] To persist data on Neon PostgreSQL, set your real DATABASE_URL in .env and restart.'
    );
    await seedDatabase(db);
  }

  const { app, stopSweeper } = createApp({ db });

  const server = app.listen(env.PORT, () => {
    console.log(`TicketLock Engine running at http://localhost:${env.PORT}`);
    console.log(`Swagger API Docs available at http://localhost:${env.PORT}/docs`);
  });

  async function shutdown(signal: string) {
    console.log(`\n[Server] Received ${signal}. Shutting down gracefully...`);
    stopSweeper();
    server.close(async () => {
      await db.close();
      console.log('[Server] Database pool closed. Goodbye!');
      process.exit(0);
    });
  }

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

bootstrap().catch((err) => {
  console.error('[Server] Fatal startup error:', err);
  process.exit(1);
});
