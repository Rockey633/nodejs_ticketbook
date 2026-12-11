import dotenv from 'dotenv';
import { z } from 'zod';

dotenv.config();

const envSchema = z.object({
  PORT: z.coerce.number().int().positive().default(4000),
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  DATABASE_URL: z
    .string()
    .min(1, 'DATABASE_URL is required (Neon PostgreSQL connection string)')
    .default('postgresql://neondb_owner:password@localhost:5432/neondb'),
  JWT_SECRET: z.string().min(16).default('dev-ticketlock-super-secret-jwt-key-2026'),
  JWT_EXPIRES_IN: z.string().default('24h'),
  SEAT_LOCK_TTL_SECONDS: z.coerce.number().int().min(10).max(3600).default(300),
  LOCK_SWEEPER_INTERVAL_MS: z.coerce.number().int().min(1000).max(300000).default(15000),
  RATE_LIMIT_WINDOW_MS: z.coerce.number().int().min(1000).default(60000),
  RATE_LIMIT_MAX_REQUESTS: z.coerce.number().int().min(10).default(120),
});

export const env = envSchema.parse(process.env);

export function isPlaceholderDatabaseUrl(url: string): boolean {
  return url.includes('YOUR_PASSWORD') || url.includes('YOUR_NEON_HOST');
}
