import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createNeonPool } from './pool.js';
import { runMigrations } from './migrate.js';
import type { DbPool } from './types.js';
import { AuthService } from '../services/auth.service.js';
import { EventService } from '../services/event.service.js';

const __filename = fileURLToPath(import.meta.url);

export async function seedDatabase(db: DbPool) {
  await runMigrations(db);

  const existingEvents = await db.query<{ count: string }>(
    'SELECT COUNT(*) AS count FROM events'
  );
  if (Number(existingEvents.rows[0].count) > 0) {
    console.log('[Seed] Database already contains events. Skipping seed.');
    return;
  }

  const authService = new AuthService(db);
  const eventService = new EventService(db);

  const admin = await authService.register({
    name: 'Platform Admin',
    email: 'admin@ticketlock.dev',
    password: 'Admin@123',
    role: 'ADMIN',
  });

  await authService.register({
    name: 'Alice Sharma',
    email: 'alice@ticketlock.dev',
    password: 'User@123',
    role: 'USER',
  });

  await authService.register({
    name: 'Bob Verma',
    email: 'bob@ticketlock.dev',
    password: 'User@123',
    role: 'USER',
  });

  const concert = await eventService.createEvent({
    title: 'Arijit Singh Live — India Tour 2026',
    description: 'Stadium concert featuring 360-degree stage and Dolby Atmos sound.',
    category: 'Concert',
    venue: 'DY Patil Stadium',
    city: 'Mumbai',
    createdBy: admin.user.id,
  });

  const techConf = await eventService.createEvent({
    title: 'Node.js & Distributed Systems Summit',
    description: 'Deep-dive engineering conference on high-concurrency backend architecture.',
    category: 'Conference',
    venue: 'BIEC Main Auditorium',
    city: 'Bengaluru',
    createdBy: admin.user.id,
  });

  const tomorrow = new Date(Date.now() + 24 * 60 * 60 * 1000);
  const nextWeek = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);

  await eventService.createShowWithSeats({
    eventId: concert.id,
    screenName: 'Main Arena — Evening Show',
    startsAt: tomorrow.toISOString(),
    rows: [
      { rowLabel: 'A', seatCount: 8, tier: 'VIP', pricePaise: 499900 },
      { rowLabel: 'B', seatCount: 8, tier: 'PREMIUM', pricePaise: 299900 },
      { rowLabel: 'C', seatCount: 8, tier: 'PREMIUM', pricePaise: 299900 },
      { rowLabel: 'D', seatCount: 8, tier: 'REGULAR', pricePaise: 149900 },
      { rowLabel: 'E', seatCount: 8, tier: 'REGULAR', pricePaise: 149900 },
    ],
  });

  await eventService.createShowWithSeats({
    eventId: techConf.id,
    screenName: 'Keynote Hall A',
    startsAt: nextWeek.toISOString(),
    rows: [
      { rowLabel: 'A', seatCount: 6, tier: 'VIP', pricePaise: 250000 },
      { rowLabel: 'B', seatCount: 8, tier: 'PREMIUM', pricePaise: 150000 },
      { rowLabel: 'C', seatCount: 8, tier: 'REGULAR', pricePaise: 90000 },
    ],
  });

  console.log('[Seed] Seeded demo users, events, shows, and seat maps successfully.');
  console.log('[Seed] Demo credentials: alice@ticketlock.dev / User@123 | admin@ticketlock.dev / Admin@123');
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const db = createNeonPool();
  seedDatabase(db)
    .then(async () => {
      await db.close();
      process.exit(0);
    })
    .catch(async (err) => {
      console.error('[Seed] Failed:', err);
      await db.close();
      process.exit(1);
    });
}
