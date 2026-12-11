import crypto from 'node:crypto';
import QRCode from 'qrcode';
import { env } from '../config/env.js';
import type { DbClient, DbPool } from '../db/types.js';
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
} from '../utils/errors.js';

interface LockedSeatRow {
  id: string;
  show_id: string;
  seat_code: string;
  tier: string;
  price_paise: number;
  status: 'AVAILABLE' | 'LOCKED' | 'BOOKED';
  locked_by: string | null;
  lock_token: string | null;
  lock_expires_at: Date | string | null;
  version: number;
}

interface BookingRow {
  id: string;
  booking_ref: string;
  user_id: string;
  show_id: string;
  status: 'PENDING' | 'CONFIRMED' | 'EXPIRED' | 'CANCELLED';
  total_amount_paise: number;
  lock_token: string;
  expires_at: Date | string;
  confirmed_at: Date | string | null;
  qr_payload: string | null;
  created_at: Date | string;
}

function isPgLockNotAvailable(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    (err as { code?: string }).code === '55P03'
  );
}

function hashPayload(payload: unknown): string {
  return crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

function generateBookingRef(): string {
  const random = crypto.randomBytes(3).toString('hex').toUpperCase();
  const year = new Date().getUTCFullYear();
  return `TKL-${year}-${random}`;
}

export class BookingService {
  constructor(
    private readonly db: DbPool,
    private readonly lockTtlSeconds: number = env.SEAT_LOCK_TTL_SECONDS
  ) {}

  /**
   * Atomically locks one or more seats for a show using PostgreSQL row-level
   * locks (SELECT ... FOR UPDATE NOWAIT) in deterministic seat-ID order to
   * prevent deadlocks and guarantee zero double-booking under high concurrency.
   */
  async lockSeats(input: {
    userId: string;
    showId: string;
    seatIds: string[];
  }) {
    const uniqueSeatIds = [...new Set(input.seatIds)].sort();
    if (uniqueSeatIds.length === 0) {
      throw new BadRequestError('At least one seatId must be selected');
    }
    if (uniqueSeatIds.length > 10) {
      throw new BadRequestError('You can lock at most 10 seats per booking');
    }

    try {
      return await this.db.withTransaction(async (client: DbClient) => {
        const showCheck = await client.query<{ id: string; status: string }>(
          'SELECT id, status FROM shows WHERE id = $1',
          [input.showId]
        );
        if (showCheck.rows.length === 0) {
          throw new NotFoundError('Show not found');
        }
        if (showCheck.rows[0].status !== 'ACTIVE') {
          throw new ConflictError('This show is no longer active for booking');
        }

        // Deterministic ORDER BY id + FOR UPDATE NOWAIT prevents deadlocks
        // and immediately rejects concurrent transactions racing for the same seat.
        const seatRes = await client.query<LockedSeatRow>(
          `SELECT id, show_id, seat_code, tier, price_paise, status,
                  locked_by, lock_token, lock_expires_at, version
           FROM seats
           WHERE show_id = $1 AND id = ANY($2::uuid[])
           ORDER BY id ASC
           FOR UPDATE NOWAIT`,
          [input.showId, uniqueSeatIds]
        );

        if (seatRes.rows.length !== uniqueSeatIds.length) {
          const foundIds = new Set(seatRes.rows.map((r) => r.id));
          const missing = uniqueSeatIds.filter((id) => !foundIds.has(id));
          throw new NotFoundError(`One or more seats were not found: ${missing.join(', ')}`);
        }

        const now = new Date();
        const unavailable: Array<{ seatCode: string; reason: string }> = [];

        for (const seat of seatRes.rows) {
          if (seat.status === 'BOOKED') {
            unavailable.push({ seatCode: seat.seat_code, reason: 'Already booked' });
          } else if (seat.status === 'LOCKED') {
            const expiresAt = seat.lock_expires_at ? new Date(seat.lock_expires_at) : null;
            if (expiresAt && expiresAt > now) {
              unavailable.push({
                seatCode: seat.seat_code,
                reason:
                  seat.locked_by === input.userId
                    ? 'Already held in another pending booking by you'
                    : 'Temporarily held by another user',
              });
            }
          }
        }

        if (unavailable.length > 0) {
          throw new ConflictError('One or more selected seats are unavailable', {
            unavailableSeats: unavailable,
          });
        }

        const lockToken = crypto.randomUUID();
        const expiresAt = new Date(now.getTime() + this.lockTtlSeconds * 1000);
        const totalAmountPaise = seatRes.rows.reduce((sum, s) => sum + s.price_paise, 0);

        await client.query(
          `UPDATE seats
           SET status = 'LOCKED',
               locked_by = $1,
               lock_token = $2,
               lock_expires_at = $3,
               version = version + 1,
               updated_at = NOW()
           WHERE show_id = $4 AND id = ANY($5::uuid[])`,
          [input.userId, lockToken, expiresAt, input.showId, uniqueSeatIds]
        );

        const bookingId = crypto.randomUUID();
        const bookingRef = generateBookingRef();

        await client.query(
          `INSERT INTO bookings (
             id, booking_ref, user_id, show_id, status,
             total_amount_paise, lock_token, expires_at
           )
           VALUES ($1, $2, $3, $4, 'PENDING', $5, $6, $7)`,
          [
            bookingId,
            bookingRef,
            input.userId,
            input.showId,
            totalAmountPaise,
            lockToken,
            expiresAt,
          ]
        );

        for (const seat of seatRes.rows) {
          await client.query(
            `INSERT INTO booking_seats (booking_id, seat_id, price_paise)
             VALUES ($1, $2, $3)`,
            [bookingId, seat.id, seat.price_paise]
          );
        }

        return {
          bookingId,
          bookingRef,
          status: 'PENDING' as const,
          showId: input.showId,
          lockToken,
          expiresAt: expiresAt.toISOString(),
          ttlSeconds: this.lockTtlSeconds,
          totalAmountPaise,
          seats: seatRes.rows.map((s) => ({
            id: s.id,
            seatCode: s.seat_code,
            tier: s.tier,
            pricePaise: s.price_paise,
          })),
        };
      });
    } catch (err) {
      if (isPgLockNotAvailable(err)) {
        throw new ConflictError(
          'Seat is currently being reserved by another concurrent request. Please try again.'
        );
      }
      throw err;
    }
  }

  /**
   * Idempotently confirms a pending booking after verifying lock ownership
   * and TTL expiration, transitioning seats from LOCKED -> BOOKED and
   * generating a verifiable QR ticket payload.
   */
  async confirmBooking(input: {
    bookingId: string;
    userId: string;
    lockToken: string;
    idempotencyKey: string;
    paymentMethod?: string;
  }) {
    const endpoint = `POST:/api/bookings/${input.bookingId}/confirm`;
    const requestHash = hashPayload({
      bookingId: input.bookingId,
      lockToken: input.lockToken,
      paymentMethod: input.paymentMethod ?? 'CARD',
    });

    return this.db.withTransaction(async (client: DbClient) => {
      // Check idempotency record first
      const idemRes = await client.query<{
        request_hash: string;
        response_status: number;
        response_body: Record<string, unknown>;
      }>(
        `SELECT request_hash, response_status, response_body
         FROM idempotency_keys
         WHERE user_id = $1 AND key = $2 AND endpoint = $3`,
        [input.userId, input.idempotencyKey, endpoint]
      );

      if (idemRes.rows.length > 0) {
        const record = idemRes.rows[0];
        if (record.request_hash !== requestHash) {
          throw new ConflictError(
            'Idempotency-Key was already used with different request parameters'
          );
        }
        return {
          idempotentReplay: true,
          booking: record.response_body,
        };
      }

      const bookingRes = await client.query<BookingRow>(
        `SELECT id, booking_ref, user_id, show_id, status, total_amount_paise,
                lock_token, expires_at, confirmed_at, qr_payload, created_at
         FROM bookings
         WHERE id = $1
         FOR UPDATE`,
        [input.bookingId]
      );

      if (bookingRes.rows.length === 0) {
        throw new NotFoundError('Booking not found');
      }

      const booking = bookingRes.rows[0];
      if (booking.user_id !== input.userId) {
        throw new ForbiddenError('You do not own this booking');
      }
      if (booking.lock_token !== input.lockToken) {
        throw new ForbiddenError('Invalid lock token for this booking');
      }
      if (booking.status === 'CONFIRMED') {
        throw new ConflictError('Booking is already confirmed');
      }
      if (booking.status === 'CANCELLED' || booking.status === 'EXPIRED') {
        throw new ConflictError(`Cannot confirm a ${booking.status.toLowerCase()} booking`);
      }

      const now = new Date();
      const expiresAt = new Date(booking.expires_at);
      if (expiresAt <= now) {
        await this.expireSingleBooking(client, booking.id, booking.lock_token);
        throw new ConflictError('Seat lock has expired. Please select seats again.');
      }

      const seatRows = await client.query<LockedSeatRow>(
        `SELECT s.id, s.show_id, s.seat_code, s.tier, s.price_paise,
                s.status, s.locked_by, s.lock_token, s.lock_expires_at, s.version
         FROM seats s
         JOIN booking_seats bs ON bs.seat_id = s.id
         WHERE bs.booking_id = $1
         ORDER BY s.id ASC
         FOR UPDATE`,
        [booking.id]
      );

      for (const seat of seatRows.rows) {
        if (
          seat.status !== 'LOCKED' ||
          seat.locked_by !== input.userId ||
          seat.lock_token !== input.lockToken
        ) {
          throw new ConflictError(
            `Seat ${seat.seat_code} lock is no longer valid`
          );
        }
      }

      const seatIds = seatRows.rows.map((s) => s.id);
      await client.query(
        `UPDATE seats
         SET status = 'BOOKED',
             lock_expires_at = NULL,
             version = version + 1,
             updated_at = NOW()
         WHERE id = ANY($1::uuid[])`,
        [seatIds]
      );

      const qrData = JSON.stringify({
        ref: booking.booking_ref,
        bookingId: booking.id,
        showId: booking.show_id,
        seats: seatRows.rows.map((s) => s.seat_code),
        confirmedAt: now.toISOString(),
      });
      const qrDataUrl = await QRCode.toDataURL(qrData);

      await client.query(
        `UPDATE bookings
         SET status = 'CONFIRMED',
             confirmed_at = $1,
             qr_payload = $2,
             updated_at = NOW()
         WHERE id = $3`,
        [now, qrDataUrl, booking.id]
      );

      const responseBody = {
        bookingId: booking.id,
        bookingRef: booking.booking_ref,
        status: 'CONFIRMED',
        showId: booking.show_id,
        totalAmountPaise: booking.total_amount_paise,
        confirmedAt: now.toISOString(),
        qrCodeDataUrl: qrDataUrl,
        seats: seatRows.rows.map((s) => ({
          id: s.id,
          seatCode: s.seat_code,
          tier: s.tier,
          pricePaise: s.price_paise,
        })),
      };

      await client.query(
        `INSERT INTO idempotency_keys (
           key, user_id, endpoint, request_hash, response_status, response_body
         )
         VALUES ($1, $2, $3, $4, 200, $5::jsonb)`,
        [
          input.idempotencyKey,
          input.userId,
          endpoint,
          requestHash,
          JSON.stringify(responseBody),
        ]
      );

      return {
        idempotentReplay: false,
        booking: responseBody,
      };
    });
  }

  /**
   * Releases a PENDING booking early, freeing its locked seats immediately.
   */
  async releaseBooking(input: { bookingId: string; userId: string }) {
    return this.db.withTransaction(async (client: DbClient) => {
      const bookingRes = await client.query<BookingRow>(
        `SELECT id, booking_ref, user_id, show_id, status, total_amount_paise,
                lock_token, expires_at, confirmed_at, qr_payload, created_at
         FROM bookings
         WHERE id = $1
         FOR UPDATE`,
        [input.bookingId]
      );

      if (bookingRes.rows.length === 0) {
        throw new NotFoundError('Booking not found');
      }

      const booking = bookingRes.rows[0];
      if (booking.user_id !== input.userId) {
        throw new ForbiddenError('You do not own this booking');
      }
      if (booking.status !== 'PENDING') {
        throw new ConflictError(`Cannot release booking in ${booking.status} state`);
      }

      await client.query(
        `UPDATE seats
         SET status = 'AVAILABLE',
             locked_by = NULL,
             lock_token = NULL,
             lock_expires_at = NULL,
             version = version + 1,
             updated_at = NOW()
         WHERE id IN (SELECT seat_id FROM booking_seats WHERE booking_id = $1)
           AND status = 'LOCKED'
           AND lock_token = $2`,
        [booking.id, booking.lock_token]
      );

      await client.query(
        `UPDATE bookings
         SET status = 'CANCELLED',
             updated_at = NOW()
         WHERE id = $1`,
        [booking.id]
      );

      return {
        bookingId: booking.id,
        bookingRef: booking.booking_ref,
        status: 'CANCELLED' as const,
      };
    });
  }

  async listUserBookings(userId: string) {
    const res = await this.db.query<{
      id: string;
      booking_ref: string;
      show_id: string;
      status: string;
      total_amount_paise: number;
      expires_at: Date | string;
      confirmed_at: Date | string | null;
      qr_payload: string | null;
      created_at: Date | string;
      event_title: string;
      venue: string;
      screen_name: string;
      starts_at: Date | string;
      seat_codes: string[];
    }>(
      `SELECT
         b.id,
         b.booking_ref,
         b.show_id,
         b.status,
         b.total_amount_paise,
         b.expires_at,
         b.confirmed_at,
         b.qr_payload,
         b.created_at,
         e.title AS event_title,
         e.venue,
         s.screen_name,
         s.starts_at,
         COALESCE(ARRAY_AGG(st.seat_code ORDER BY st.seat_code) FILTER (WHERE st.id IS NOT NULL), '{}') AS seat_codes
       FROM bookings b
       JOIN shows s ON s.id = b.show_id
       JOIN events e ON e.id = s.event_id
       LEFT JOIN booking_seats bs ON bs.booking_id = b.id
       LEFT JOIN seats st ON st.id = bs.seat_id
       WHERE b.user_id = $1
       GROUP BY b.id, e.title, e.venue, s.screen_name, s.starts_at
       ORDER BY b.created_at DESC`,
      [userId]
    );

    return res.rows.map((row) => ({
      bookingId: row.id,
      bookingRef: row.booking_ref,
      showId: row.show_id,
      eventTitle: row.event_title,
      venue: row.venue,
      screenName: row.screen_name,
      startsAt: new Date(row.starts_at).toISOString(),
      status: row.status,
      totalAmountPaise: row.total_amount_paise,
      seats: row.seat_codes,
      expiresAt: new Date(row.expires_at).toISOString(),
      confirmedAt: row.confirmed_at ? new Date(row.confirmed_at).toISOString() : null,
      qrCodeDataUrl: row.qr_payload,
      createdAt: new Date(row.created_at).toISOString(),
    }));
  }

  /**
   * Background sweeper job: releases expired seat locks and marks stale
   * PENDING bookings as EXPIRED.
   */
  async releaseExpiredLocks(): Promise<{ releasedSeats: number; expiredBookings: number }> {
    return this.db.withTransaction(async (client: DbClient) => {
      const releasedSeatsRes = await client.query<{ id: string }>(
        `UPDATE seats
         SET status = 'AVAILABLE',
             locked_by = NULL,
             lock_token = NULL,
             lock_expires_at = NULL,
             version = version + 1,
             updated_at = NOW()
         WHERE status = 'LOCKED'
           AND lock_expires_at <= NOW()
         RETURNING id`
      );

      const expiredBookingsRes = await client.query<{ id: string }>(
        `UPDATE bookings
         SET status = 'EXPIRED',
             updated_at = NOW()
         WHERE status = 'PENDING'
           AND expires_at <= NOW()
         RETURNING id`
      );

      return {
        releasedSeats: releasedSeatsRes.rows.length,
        expiredBookings: expiredBookingsRes.rows.length,
      };
    });
  }

  private async expireSingleBooking(
    client: DbClient,
    bookingId: string,
    lockToken: string
  ): Promise<void> {
    await client.query(
      `UPDATE seats
       SET status = 'AVAILABLE',
           locked_by = NULL,
           lock_token = NULL,
           lock_expires_at = NULL,
           version = version + 1,
           updated_at = NOW()
       WHERE id IN (SELECT seat_id FROM booking_seats WHERE booking_id = $1)
         AND status = 'LOCKED'
         AND lock_token = $2`,
      [bookingId, lockToken]
    );

    await client.query(
      `UPDATE bookings
       SET status = 'EXPIRED',
           updated_at = NOW()
       WHERE id = $1`,
      [bookingId]
    );
  }
}
