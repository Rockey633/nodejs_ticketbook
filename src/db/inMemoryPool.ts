import crypto from 'node:crypto';
import type { QueryResult, QueryResultRow } from 'pg';
import type { DbClient, DbPool } from './types.js';

interface UserRecord {
  id: string;
  name: string;
  email: string;
  password_hash: string;
  role: 'USER' | 'ADMIN';
  created_at: Date;
}

interface EventRecord {
  id: string;
  title: string;
  description: string;
  category: string;
  venue: string;
  city: string;
  banner_url: string | null;
  created_by: string | null;
  created_at: Date;
}

interface ShowRecord {
  id: string;
  event_id: string;
  screen_name: string;
  starts_at: Date;
  total_seats: number;
  status: 'ACTIVE' | 'CANCELLED' | 'COMPLETED';
  created_at: Date;
}

interface SeatRecord {
  id: string;
  show_id: string;
  row_label: string;
  seat_number: number;
  seat_code: string;
  tier: 'VIP' | 'PREMIUM' | 'REGULAR';
  price_paise: number;
  status: 'AVAILABLE' | 'LOCKED' | 'BOOKED';
  locked_by: string | null;
  lock_token: string | null;
  lock_expires_at: Date | null;
  version: number;
  updated_at: Date;
}

interface BookingRecord {
  id: string;
  booking_ref: string;
  user_id: string;
  show_id: string;
  status: 'PENDING' | 'CONFIRMED' | 'EXPIRED' | 'CANCELLED';
  total_amount_paise: number;
  lock_token: string;
  expires_at: Date;
  confirmed_at: Date | null;
  qr_payload: string | null;
  created_at: Date;
  updated_at: Date;
}

interface BookingSeatRecord {
  booking_id: string;
  seat_id: string;
  price_paise: number;
}

interface IdempotencyRecord {
  key: string;
  user_id: string;
  endpoint: string;
  request_hash: string;
  response_status: number;
  response_body: Record<string, unknown>;
}

/**
 * In-memory PostgreSQL-compatible pool that simulates row-level
 * FOR UPDATE / FOR UPDATE NOWAIT locking across concurrent async transactions.
 * Used by automated tests and as a local demo fallback before Neon DATABASE_URL is configured.
 */
export class InMemoryPostgresPool implements DbPool {
  public users: UserRecord[] = [];
  public events: EventRecord[] = [];
  public shows: ShowRecord[] = [];
  public seats: SeatRecord[] = [];
  public bookings: BookingRecord[] = [];
  public bookingSeats: BookingSeatRecord[] = [];
  public idempotencyKeys: IdempotencyRecord[] = [];
  public appliedMigrations = new Set<string>();

  private activeSeatLocks = new Map<string, string>();
  private activeBookingLocks = new Map<string, string>();

  async healthCheck(): Promise<boolean> {
    return true;
  }

  async close(): Promise<void> {}

  async query<T extends QueryResultRow = QueryResultRow>(
    text: string,
    params: unknown[] = []
  ): Promise<QueryResult<T>> {
    return this.executeQuery<T>(text, params, null);
  }

  async withTransaction<T>(fn: (client: DbClient) => Promise<T>): Promise<T> {
    const txId = crypto.randomUUID();
    const snapshot = {
      users: structuredClone(this.users),
      events: structuredClone(this.events),
      shows: structuredClone(this.shows),
      seats: structuredClone(this.seats),
      bookings: structuredClone(this.bookings),
      bookingSeats: structuredClone(this.bookingSeats),
      idempotencyKeys: structuredClone(this.idempotencyKeys),
    };

    const client: DbClient = {
      query: <R extends QueryResultRow = QueryResultRow>(
        text: string,
        params: unknown[] = []
      ) => this.executeQuery<R>(text, params, txId),
    };

    try {
      const result = await fn(client);
      this.releaseTxLocks(txId);
      return result;
    } catch (err) {
      this.users = snapshot.users;
      this.events = snapshot.events;
      this.shows = snapshot.shows;
      this.seats = snapshot.seats;
      this.bookings = snapshot.bookings;
      this.bookingSeats = snapshot.bookingSeats;
      this.idempotencyKeys = snapshot.idempotencyKeys;
      this.releaseTxLocks(txId);
      throw err;
    }
  }

  private releaseTxLocks(txId: string) {
    for (const [seatId, owner] of this.activeSeatLocks.entries()) {
      if (owner === txId) this.activeSeatLocks.delete(seatId);
    }
    for (const [bookingId, owner] of this.activeBookingLocks.entries()) {
      if (owner === txId) this.activeBookingLocks.delete(bookingId);
    }
  }

  private makeResult<T extends QueryResultRow>(rows: T[]): QueryResult<T> {
    return {
      command: 'SELECT',
      rowCount: rows.length,
      oid: 0,
      fields: [],
      rows,
    };
  }

  private async executeQuery<T extends QueryResultRow>(
    rawText: string,
    params: unknown[],
    txId: string | null
  ): Promise<QueryResult<T>> {
    const sql = rawText.replace(/\s+/g, ' ').trim();

    if (sql === 'SELECT 1') {
      return this.makeResult([{ '?column?': 1 } as unknown as T]);
    }

    // --- MIGRATIONS & SEED HELPERS ---
    if (sql.includes('CREATE TABLE IF NOT EXISTS')) {
      return this.makeResult([]);
    }
    if (sql === 'SELECT filename FROM schema_migrations') {
      return this.makeResult(
        [...this.appliedMigrations].map((filename) => ({ filename })) as unknown as T[]
      );
    }
    if (sql.startsWith('INSERT INTO schema_migrations')) {
      this.appliedMigrations.add(String(params[0]));
      return this.makeResult([]);
    }
    if (sql === 'SELECT COUNT(*) AS count FROM events') {
      return this.makeResult([{ count: String(this.events.length) }] as unknown as T[]);
    }

    // --- USERS ---
    if (sql.startsWith('SELECT id FROM users WHERE email = $1')) {
      const email = String(params[0]);
      const found = this.users.filter((u) => u.email === email).map((u) => ({ id: u.id }));
      return this.makeResult(found as unknown as T[]);
    }

    if (sql.startsWith('INSERT INTO users')) {
      const [id, name, email, password_hash, role] = params as [
        string,
        string,
        string,
        string,
        'USER' | 'ADMIN',
      ];
      const user: UserRecord = {
        id,
        name,
        email,
        password_hash,
        role,
        created_at: new Date(),
      };
      this.users.push(user);
      return this.makeResult([user] as unknown as T[]);
    }

    if (sql.includes('FROM users WHERE email = $1')) {
      const email = String(params[0]);
      const found = this.users.filter((u) => u.email === email);
      return this.makeResult(found as unknown as T[]);
    }

    if (sql.includes('FROM users WHERE id = $1')) {
      const id = String(params[0]);
      const found = this.users.filter((u) => u.id === id);
      return this.makeResult(found as unknown as T[]);
    }

    // --- EVENTS ---
    if (sql.includes('FROM events ORDER BY created_at DESC')) {
      const sorted = [...this.events].sort(
        (a, b) => b.created_at.getTime() - a.created_at.getTime()
      );
      return this.makeResult(sorted as unknown as T[]);
    }

    if (sql.startsWith('INSERT INTO events')) {
      const [id, title, description, category, venue, city, banner_url, created_by] = params as [
        string,
        string,
        string,
        string,
        string,
        string,
        string | null,
        string | null,
      ];
      const ev: EventRecord = {
        id,
        title,
        description,
        category,
        venue,
        city,
        banner_url,
        created_by,
        created_at: new Date(),
      };
      this.events.push(ev);
      return this.makeResult([ev] as unknown as T[]);
    }

    if (sql.startsWith('SELECT id FROM events WHERE id = $1')) {
      const id = String(params[0]);
      return this.makeResult(
        this.events.filter((e) => e.id === id).map((e) => ({ id: e.id })) as unknown as T[]
      );
    }

    // --- SHOWS ---
    if (sql.includes('FROM shows s LEFT JOIN seats st')) {
      const now = Date.now();
      const rows = [...this.shows]
        .sort((a, b) => a.starts_at.getTime() - b.starts_at.getTime())
        .map((s) => {
          const showSeats = this.seats.filter((st) => st.show_id === s.id);
          const available = showSeats.filter(
            (st) =>
              st.status === 'AVAILABLE' ||
              (st.status === 'LOCKED' &&
                st.lock_expires_at !== null &&
                st.lock_expires_at.getTime() <= now)
          ).length;
          const locked = showSeats.filter(
            (st) =>
              st.status === 'LOCKED' &&
              st.lock_expires_at !== null &&
              st.lock_expires_at.getTime() > now
          ).length;
          const booked = showSeats.filter((st) => st.status === 'BOOKED').length;
          return {
            id: s.id,
            event_id: s.event_id,
            screen_name: s.screen_name,
            starts_at: s.starts_at,
            total_seats: s.total_seats,
            status: s.status,
            available_seats: String(available),
            locked_seats: String(locked),
            booked_seats: String(booked),
          };
        });
      return this.makeResult(rows as unknown as T[]);
    }

    if (sql.startsWith('INSERT INTO shows')) {
      const [id, event_id, screen_name, starts_at, total_seats] = params as [
        string,
        string,
        string,
        Date,
        number,
      ];
      const show: ShowRecord = {
        id,
        event_id,
        screen_name,
        starts_at: new Date(starts_at),
        total_seats,
        status: 'ACTIVE',
        created_at: new Date(),
      };
      this.shows.push(show);
      return this.makeResult([show] as unknown as T[]);
    }

    if (sql.startsWith('SELECT id, status FROM shows WHERE id = $1')) {
      const id = String(params[0]);
      const found = this.shows
        .filter((s) => s.id === id)
        .map((s) => ({ id: s.id, status: s.status }));
      return this.makeResult(found as unknown as T[]);
    }

    if (sql.includes('FROM shows s JOIN events e ON e.id = s.event_id WHERE s.id = $1')) {
      const showId = String(params[0]);
      const show = this.shows.find((s) => s.id === showId);
      if (!show) return this.makeResult([]);
      const ev = this.events.find((e) => e.id === show.event_id)!;
      return this.makeResult([
        {
          id: show.id,
          event_id: show.event_id,
          event_title: ev.title,
          venue: ev.venue,
          city: ev.city,
          screen_name: show.screen_name,
          starts_at: show.starts_at,
          total_seats: show.total_seats,
          status: show.status,
        },
      ] as unknown as T[]);
    }

    // --- SEATS ---
    if (sql.startsWith('INSERT INTO seats')) {
      const [id, show_id, row_label, seat_number, seat_code, tier, price_paise] = params as [
        string,
        string,
        string,
        number,
        string,
        'VIP' | 'PREMIUM' | 'REGULAR',
        number,
      ];
      this.seats.push({
        id,
        show_id,
        row_label,
        seat_number,
        seat_code,
        tier,
        price_paise,
        status: 'AVAILABLE',
        locked_by: null,
        lock_token: null,
        lock_expires_at: null,
        version: 1,
        updated_at: new Date(),
      });
      return this.makeResult([]);
    }

    if (sql.includes('FROM seats WHERE show_id = $1 ORDER BY row_label ASC')) {
      const showId = String(params[0]);
      const rows = this.seats
        .filter((s) => s.show_id === showId)
        .sort((a, b) =>
          a.row_label === b.row_label
            ? a.seat_number - b.seat_number
            : a.row_label.localeCompare(b.row_label)
        );
      return this.makeResult(rows as unknown as T[]);
    }

    if (
      sql.includes('FROM seats WHERE show_id = $1 AND id = ANY($2::uuid[])') &&
      sql.includes('FOR UPDATE NOWAIT')
    ) {
      const showId = String(params[0]);
      const seatIds = params[1] as string[];
      const matched = this.seats
        .filter((s) => s.show_id === showId && seatIds.includes(s.id))
        .sort((a, b) => a.id.localeCompare(b.id));

      if (txId) {
        for (const s of matched) {
          const holder = this.activeSeatLocks.get(s.id);
          if (holder && holder !== txId) {
            const pgErr = new Error('could not obtain lock on row in relation "seats"');
            (pgErr as Error & { code: string }).code = '55P03';
            throw pgErr;
          }
          this.activeSeatLocks.set(s.id, txId);
        }
        await new Promise((r) => setTimeout(r, 5));
      }

      return this.makeResult(structuredClone(matched) as unknown as T[]);
    }

    if (sql.startsWith("UPDATE seats SET status = 'LOCKED'")) {
      const [userId, lockToken, expiresAt, showId, seatIds] = params as [
        string,
        string,
        Date,
        string,
        string[],
      ];
      for (const seat of this.seats) {
        if (seat.show_id === showId && seatIds.includes(seat.id)) {
          seat.status = 'LOCKED';
          seat.locked_by = userId;
          seat.lock_token = lockToken;
          seat.lock_expires_at = new Date(expiresAt);
          seat.version += 1;
          seat.updated_at = new Date();
        }
      }
      return this.makeResult([]);
    }

    if (
      sql.includes(
        'FROM seats s JOIN booking_seats bs ON bs.seat_id = s.id WHERE bs.booking_id = $1'
      )
    ) {
      const bookingId = String(params[0]);
      const seatIds = this.bookingSeats
        .filter((bs) => bs.booking_id === bookingId)
        .map((bs) => bs.seat_id);
      const matched = this.seats
        .filter((s) => seatIds.includes(s.id))
        .sort((a, b) => a.id.localeCompare(b.id));
      return this.makeResult(structuredClone(matched) as unknown as T[]);
    }

    if (sql.startsWith("UPDATE seats SET status = 'BOOKED'")) {
      const seatIds = params[0] as string[];
      for (const seat of this.seats) {
        if (seatIds.includes(seat.id)) {
          seat.status = 'BOOKED';
          seat.lock_expires_at = null;
          seat.version += 1;
          seat.updated_at = new Date();
        }
      }
      return this.makeResult([]);
    }

    if (
      sql.includes("SET status = 'AVAILABLE'") &&
      sql.includes('FROM booking_seats WHERE booking_id = $1')
    ) {
      const [bookingId, lockToken] = params as [string, string];
      const seatIds = this.bookingSeats
        .filter((bs) => bs.booking_id === bookingId)
        .map((bs) => bs.seat_id);
      for (const seat of this.seats) {
        if (
          seatIds.includes(seat.id) &&
          seat.status === 'LOCKED' &&
          seat.lock_token === lockToken
        ) {
          seat.status = 'AVAILABLE';
          seat.locked_by = null;
          seat.lock_token = null;
          seat.lock_expires_at = null;
          seat.version += 1;
          seat.updated_at = new Date();
        }
      }
      return this.makeResult([]);
    }

    if (sql.includes("SET status = 'AVAILABLE'") && sql.includes('lock_expires_at <= NOW()')) {
      const now = Date.now();
      const released: Array<{ id: string }> = [];
      for (const seat of this.seats) {
        if (
          seat.status === 'LOCKED' &&
          seat.lock_expires_at !== null &&
          seat.lock_expires_at.getTime() <= now
        ) {
          seat.status = 'AVAILABLE';
          seat.locked_by = null;
          seat.lock_token = null;
          seat.lock_expires_at = null;
          seat.version += 1;
          seat.updated_at = new Date();
          released.push({ id: seat.id });
        }
      }
      return this.makeResult(released as unknown as T[]);
    }

    // --- BOOKINGS ---
    if (sql.startsWith('INSERT INTO bookings')) {
      const [id, booking_ref, user_id, show_id, total_amount_paise, lock_token, expires_at] =
        params as [string, string, string, string, number, string, Date];
      this.bookings.push({
        id,
        booking_ref,
        user_id,
        show_id,
        status: 'PENDING',
        total_amount_paise,
        lock_token,
        expires_at: new Date(expires_at),
        confirmed_at: null,
        qr_payload: null,
        created_at: new Date(),
        updated_at: new Date(),
      });
      return this.makeResult([]);
    }

    if (sql.startsWith('INSERT INTO booking_seats')) {
      const [booking_id, seat_id, price_paise] = params as [string, string, number];
      this.bookingSeats.push({ booking_id, seat_id, price_paise });
      return this.makeResult([]);
    }

    if (sql.includes('FROM idempotency_keys WHERE user_id = $1 AND key = $2 AND endpoint = $3')) {
      const [userId, key, endpoint] = params as [string, string, string];
      const found = this.idempotencyKeys.filter(
        (k) => k.user_id === userId && k.key === key && k.endpoint === endpoint
      );
      return this.makeResult(found as unknown as T[]);
    }

    if (sql.startsWith('INSERT INTO idempotency_keys')) {
      const [key, user_id, endpoint, request_hash, response_body_json] = params as [
        string,
        string,
        string,
        string,
        string,
      ];
      this.idempotencyKeys.push({
        key,
        user_id,
        endpoint,
        request_hash,
        response_status: 200,
        response_body: JSON.parse(response_body_json) as Record<string, unknown>,
      });
      return this.makeResult([]);
    }

    if (sql.includes('FROM bookings WHERE id = $1 FOR UPDATE')) {
      const bookingId = String(params[0]);
      if (txId) {
        const holder = this.activeBookingLocks.get(bookingId);
        if (holder && holder !== txId) {
          const pgErr = new Error('could not obtain lock on booking');
          (pgErr as Error & { code: string }).code = '55P03';
          throw pgErr;
        }
        this.activeBookingLocks.set(bookingId, txId);
      }
      const found = this.bookings.filter((b) => b.id === bookingId);
      return this.makeResult(structuredClone(found) as unknown as T[]);
    }

    if (sql.startsWith("UPDATE bookings SET status = 'CONFIRMED'")) {
      const [confirmedAt, qrPayload, bookingId] = params as [Date, string, string];
      const booking = this.bookings.find((b) => b.id === bookingId);
      if (booking) {
        booking.status = 'CONFIRMED';
        booking.confirmed_at = new Date(confirmedAt);
        booking.qr_payload = qrPayload;
        booking.updated_at = new Date();
      }
      return this.makeResult([]);
    }

    if (sql.startsWith("UPDATE bookings SET status = 'CANCELLED'")) {
      const bookingId = String(params[0]);
      const booking = this.bookings.find((b) => b.id === bookingId);
      if (booking) {
        booking.status = 'CANCELLED';
        booking.updated_at = new Date();
      }
      return this.makeResult([]);
    }

    if (sql.startsWith("UPDATE bookings SET status = 'EXPIRED'") && sql.includes('WHERE id = $1')) {
      const bookingId = String(params[0]);
      const booking = this.bookings.find((b) => b.id === bookingId);
      if (booking) {
        booking.status = 'EXPIRED';
        booking.updated_at = new Date();
      }
      return this.makeResult([]);
    }

    if (sql.includes("SET status = 'EXPIRED'") && sql.includes('expires_at <= NOW()')) {
      const now = Date.now();
      const expired: Array<{ id: string }> = [];
      for (const booking of this.bookings) {
        if (booking.status === 'PENDING' && booking.expires_at.getTime() <= now) {
          booking.status = 'EXPIRED';
          booking.updated_at = new Date();
          expired.push({ id: booking.id });
        }
      }
      return this.makeResult(expired as unknown as T[]);
    }

    if (sql.includes('FROM bookings b JOIN shows s ON s.id = b.show_id')) {
      const userId = String(params[0]);
      const rows = this.bookings
        .filter((b) => b.user_id === userId)
        .sort((a, b) => b.created_at.getTime() - a.created_at.getTime())
        .map((b) => {
          const show = this.shows.find((s) => s.id === b.show_id)!;
          const ev = this.events.find((e) => e.id === show.event_id)!;
          const seatIds = this.bookingSeats
            .filter((bs) => bs.booking_id === b.id)
            .map((bs) => bs.seat_id);
          const seatCodes = this.seats
            .filter((st) => seatIds.includes(st.id))
            .map((st) => st.seat_code)
            .sort();
          return {
            id: b.id,
            booking_ref: b.booking_ref,
            show_id: b.show_id,
            status: b.status,
            total_amount_paise: b.total_amount_paise,
            expires_at: b.expires_at,
            confirmed_at: b.confirmed_at,
            qr_payload: b.qr_payload,
            created_at: b.created_at,
            event_title: ev.title,
            venue: ev.venue,
            screen_name: show.screen_name,
            starts_at: show.starts_at,
            seat_codes: seatCodes,
          };
        });
      return this.makeResult(rows as unknown as T[]);
    }

    throw new Error(`InMemoryPostgresPool: Unhandled SQL query: ${sql}`);
  }
}
