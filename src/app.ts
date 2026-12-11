import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express, { type Express } from 'express';
import cors from 'cors';
import helmet from 'helmet';
import swaggerUi from 'swagger-ui-express';
import { env } from './config/env.js';
import type { DbPool } from './db/types.js';
import { AuthService } from './services/auth.service.js';
import { EventService } from './services/event.service.js';
import { BookingService } from './services/booking.service.js';
import { createAuthRouter } from './routes/auth.routes.js';
import { createEventRouter } from './routes/event.routes.js';
import { createBookingRouter } from './routes/booking.routes.js';
import { createRateLimiter } from './middleware/rateLimit.middleware.js';
import { errorHandler, notFoundHandler } from './middleware/error.middleware.js';
import { openApiSpec } from './docs/openapi.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export interface AppDependencies {
  db: DbPool;
  enableSweeper?: boolean;
  lockTtlSeconds?: number;
}

export function createApp(deps: AppDependencies): {
  app: Express;
  bookingService: BookingService;
  stopSweeper: () => void;
} {
  const app = express();

  const authService = new AuthService(deps.db);
  const eventService = new EventService(deps.db);
  const bookingService = new BookingService(
    deps.db,
    deps.lockTtlSeconds ?? env.SEAT_LOCK_TTL_SECONDS
  );

  app.use(
    helmet({
      contentSecurityPolicy: false, // Allows inline script in demo seat-map UI & Swagger UI
    })
  );
  app.use(cors());
  app.use(express.json({ limit: '1mb' }));

  app.use(
    '/api',
    createRateLimiter({
      windowMs: env.RATE_LIMIT_WINDOW_MS,
      maxRequests: env.RATE_LIMIT_MAX_REQUESTS,
    })
  );

  app.get('/health', async (_req, res) => {
    const dbOk = await deps.db.healthCheck();
    res.status(dbOk ? 200 : 503).json({
      status: dbOk ? 'ok' : 'degraded',
      service: 'ticketlock-engine',
      database: dbOk ? 'connected' : 'disconnected',
      timestamp: new Date().toISOString(),
    });
  });

  app.use('/docs', swaggerUi.serve, swaggerUi.setup(openApiSpec));

  app.use('/api/auth', createAuthRouter(authService));
  app.use('/api', createEventRouter(eventService));
  app.use('/api/bookings', createBookingRouter(bookingService));

  const localPublicDir = path.resolve(__dirname, '..', 'public');
  const publicDir = fs.existsSync(localPublicDir)
    ? localPublicDir
    : path.resolve(process.cwd(), 'public');
  app.use(express.static(publicDir));

  app.use(notFoundHandler);
  app.use(errorHandler);

  let sweeperTimer: NodeJS.Timeout | null = null;
  if (deps.enableSweeper ?? env.NODE_ENV !== 'test') {
    sweeperTimer = setInterval(async () => {
      try {
        const res = await bookingService.releaseExpiredLocks();
        if (res.releasedSeats > 0 || res.expiredBookings > 0) {
          console.log(
            `[Sweeper] Released ${res.releasedSeats} seat(s), expired ${res.expiredBookings} booking(s)`
          );
        }
      } catch (err) {
        console.error('[Sweeper] Failed to sweep expired locks:', err);
      }
    }, env.LOCK_SWEEPER_INTERVAL_MS);
    sweeperTimer.unref();
  }

  return {
    app,
    bookingService,
    stopSweeper: () => {
      if (sweeperTimer) {
        clearInterval(sweeperTimer);
        sweeperTimer = null;
      }
    },
  };
}
