import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { AuthService } from '../src/services/auth.service.js';
import { EventService } from '../src/services/event.service.js';
import { InMemoryPostgresPool } from '../src/db/inMemoryPool.js';

describe('TicketLock High-Concurrency Booking Engine', () => {
  let db: InMemoryPostgresPool;
  let adminToken: string;
  let aliceToken: string;
  let bobToken: string;
  let showId: string;
  let seatIds: string[];

  beforeEach(async () => {
    db = new InMemoryPostgresPool();
    const authService = new AuthService(db);
    const eventService = new EventService(db);

    const admin = await authService.register({
      name: 'Admin',
      email: 'admin@ticketlock.dev',
      password: 'Password123',
      role: 'ADMIN',
    });
    const alice = await authService.register({
      name: 'Alice',
      email: 'alice@ticketlock.dev',
      password: 'Password123',
      role: 'USER',
    });
    const bob = await authService.register({
      name: 'Bob',
      email: 'bob@ticketlock.dev',
      password: 'Password123',
      role: 'USER',
    });

    adminToken = admin.token;
    aliceToken = alice.token;
    bobToken = bob.token;

    const event = await eventService.createEvent({
      title: 'Coldplay Live',
      category: 'Concert',
      venue: 'Narendra Modi Stadium',
      city: 'Ahmedabad',
      createdBy: admin.user.id,
    });

    const show = await eventService.createShowWithSeats({
      eventId: event.id,
      screenName: 'Arena A',
      startsAt: new Date(Date.now() + 86400_000).toISOString(),
      rows: [
        { rowLabel: 'A', seatCount: 4, tier: 'VIP', pricePaise: 500000 },
        { rowLabel: 'B', seatCount: 4, tier: 'REGULAR', pricePaise: 200000 },
      ],
    });

    showId = show.id;
    const seatMap = await eventService.getShowSeatMap(showId);
    seatIds = seatMap.seats.map((s) => s.id);
  });

  it('enforces RBAC on admin event creation', async () => {
    const { app } = createApp({ db, enableSweeper: false });

    const forbiddenRes = await request(app)
      .post('/api/events')
      .set('Authorization', `Bearer ${aliceToken}`)
      .send({
        title: 'Unauthorized Event',
        category: 'Music',
        venue: 'Hall',
        city: 'Pune',
      });
    expect(forbiddenRes.status).toBe(403);

    const createdRes = await request(app)
      .post('/api/events')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        title: 'Tech Summit 2026',
        category: 'Conference',
        venue: 'Convention Center',
        city: 'Bengaluru',
      });
    expect(createdRes.status).toBe(201);
  });

  it('prevents double-booking when 15 concurrent requests race for the same seat', async () => {
    const { app } = createApp({ db, enableSweeper: false });
    const targetSeat = seatIds[0];

    const attempts = Array.from({ length: 15 }, (_, idx) =>
      request(app)
        .post('/api/bookings/lock')
        .set('Authorization', `Bearer ${idx % 2 === 0 ? aliceToken : bobToken}`)
        .send({ showId, seatIds: [targetSeat] })
    );

    const responses = await Promise.all(attempts);
    const successes = responses.filter((r) => r.status === 201);
    const conflicts = responses.filter((r) => r.status === 409);

    expect(successes).toHaveLength(1);
    expect(conflicts).toHaveLength(14);
  });

  it('confirms booking idempotently and generates QR ticket', async () => {
    const { app } = createApp({ db, enableSweeper: false });
    const selectedSeats = [seatIds[0], seatIds[1]];

    const lockRes = await request(app)
      .post('/api/bookings/lock')
      .set('Authorization', `Bearer ${aliceToken}`)
      .send({ showId, seatIds: selectedSeats });

    expect(lockRes.status).toBe(201);
    const { bookingId, lockToken, totalAmountPaise } = lockRes.body.booking;
    expect(totalAmountPaise).toBe(1000000);

    // First confirmation
    const confirm1 = await request(app)
      .post(`/api/bookings/${bookingId}/confirm`)
      .set('Authorization', `Bearer ${aliceToken}`)
      .set('Idempotency-Key', 'payment-key-0001')
      .send({ lockToken, paymentMethod: 'UPI' });

    expect(confirm1.status).toBe(200);
    expect(confirm1.body.idempotentReplay).toBe(false);
    expect(confirm1.body.booking.status).toBe('CONFIRMED');
    expect(confirm1.body.booking.qrCodeDataUrl).toMatch(/^data:image\/png;base64,/);

    // Duplicate retry with same Idempotency-Key returns cached result
    const confirm2 = await request(app)
      .post(`/api/bookings/${bookingId}/confirm`)
      .set('Authorization', `Bearer ${aliceToken}`)
      .set('Idempotency-Key', 'payment-key-0001')
      .send({ lockToken, paymentMethod: 'UPI' });

    expect(confirm2.status).toBe(200);
    expect(confirm2.body.idempotentReplay).toBe(true);
    expect(confirm2.body.booking.bookingRef).toBe(confirm1.body.booking.bookingRef);

    // Another user cannot lock already-booked seats
    const bobAttempt = await request(app)
      .post('/api/bookings/lock')
      .set('Authorization', `Bearer ${bobToken}`)
      .send({ showId, seatIds: [seatIds[0]] });
    expect(bobAttempt.status).toBe(409);
  });

  it('releases expired locks via background sweeper so other users can book', async () => {
    const { app, bookingService } = createApp({
      db,
      enableSweeper: false,
      lockTtlSeconds: 1,
    });

    const lockRes = await request(app)
      .post('/api/bookings/lock')
      .set('Authorization', `Bearer ${aliceToken}`)
      .send({ showId, seatIds: [seatIds[2]] });
    expect(lockRes.status).toBe(201);

    // Wait for 1s TTL to expire
    await new Promise((r) => setTimeout(r, 1100));

    const swept = await bookingService.releaseExpiredLocks();
    expect(swept.releasedSeats).toBe(1);
    expect(swept.expiredBookings).toBe(1);

    // Now Bob can lock the freed seat
    const bobLock = await request(app)
      .post('/api/bookings/lock')
      .set('Authorization', `Bearer ${bobToken}`)
      .send({ showId, seatIds: [seatIds[2]] });
    expect(bobLock.status).toBe(201);
  });

  it('allows user to release pending hold early', async () => {
    const { app } = createApp({ db, enableSweeper: false });

    const lockRes = await request(app)
      .post('/api/bookings/lock')
      .set('Authorization', `Bearer ${aliceToken}`)
      .send({ showId, seatIds: [seatIds[3]] });
    expect(lockRes.status).toBe(201);

    const releaseRes = await request(app)
      .post(`/api/bookings/${lockRes.body.booking.bookingId}/release`)
      .set('Authorization', `Bearer ${aliceToken}`);
    expect(releaseRes.status).toBe(200);
    expect(releaseRes.body.booking.status).toBe('CANCELLED');

    const bobLock = await request(app)
      .post('/api/bookings/lock')
      .set('Authorization', `Bearer ${bobToken}`)
      .send({ showId, seatIds: [seatIds[3]] });
    expect(bobLock.status).toBe(201);
  });
});
