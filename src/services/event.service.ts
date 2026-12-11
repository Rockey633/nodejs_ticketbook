import crypto from 'node:crypto';
import type { DbClient, DbPool } from '../db/types.js';
import { BadRequestError, NotFoundError } from '../utils/errors.js';

export type SeatTier = 'VIP' | 'PREMIUM' | 'REGULAR';

export interface RowConfig {
  rowLabel: string;
  seatCount: number;
  tier: SeatTier;
  pricePaise: number;
}

export interface CreateEventInput {
  title: string;
  description?: string;
  category: string;
  venue: string;
  city: string;
  bannerUrl?: string;
  createdBy?: string;
}

export interface CreateShowInput {
  eventId: string;
  screenName: string;
  startsAt: string;
  rows: RowConfig[];
}

export interface SeatView {
  id: string;
  showId: string;
  rowLabel: string;
  seatNumber: number;
  seatCode: string;
  tier: SeatTier;
  pricePaise: number;
  status: 'AVAILABLE' | 'LOCKED' | 'BOOKED';
  lockedBy: string | null;
  lockExpiresAt: string | null;
}

export class EventService {
  constructor(private readonly db: DbPool) {}

  async listEvents() {
    const eventsRes = await this.db.query<{
      id: string;
      title: string;
      description: string;
      category: string;
      venue: string;
      city: string;
      banner_url: string | null;
      created_at: Date | string;
    }>(
      `SELECT id, title, description, category, venue, city, banner_url, created_at
       FROM events
       ORDER BY created_at DESC`
    );

    const showsRes = await this.db.query<{
      id: string;
      event_id: string;
      screen_name: string;
      starts_at: Date | string;
      total_seats: number;
      status: string;
      available_seats: string;
      locked_seats: string;
      booked_seats: string;
    }>(
      `SELECT
         s.id,
         s.event_id,
         s.screen_name,
         s.starts_at,
         s.total_seats,
         s.status,
         COUNT(*) FILTER (
           WHERE st.status = 'AVAILABLE'
              OR (st.status = 'LOCKED' AND st.lock_expires_at <= NOW())
         ) AS available_seats,
         COUNT(*) FILTER (
           WHERE st.status = 'LOCKED' AND st.lock_expires_at > NOW()
         ) AS locked_seats,
         COUNT(*) FILTER (WHERE st.status = 'BOOKED') AS booked_seats
       FROM shows s
       LEFT JOIN seats st ON st.show_id = s.id
       GROUP BY s.id
       ORDER BY s.starts_at ASC`
    );

    const showsByEvent = new Map<string, Array<Record<string, unknown>>>();
    for (const show of showsRes.rows) {
      const list = showsByEvent.get(show.event_id) ?? [];
      list.push({
        id: show.id,
        eventId: show.event_id,
        screenName: show.screen_name,
        startsAt: new Date(show.starts_at).toISOString(),
        totalSeats: show.total_seats,
        status: show.status,
        availability: {
          available: Number(show.available_seats),
          locked: Number(show.locked_seats),
          booked: Number(show.booked_seats),
        },
      });
      showsByEvent.set(show.event_id, list);
    }

    return eventsRes.rows.map((ev) => ({
      id: ev.id,
      title: ev.title,
      description: ev.description,
      category: ev.category,
      venue: ev.venue,
      city: ev.city,
      bannerUrl: ev.banner_url,
      createdAt: new Date(ev.created_at).toISOString(),
      shows: showsByEvent.get(ev.id) ?? [],
    }));
  }

  async createEvent(input: CreateEventInput) {
    const id = crypto.randomUUID();
    const res = await this.db.query<{
      id: string;
      title: string;
      description: string;
      category: string;
      venue: string;
      city: string;
      banner_url: string | null;
      created_at: Date | string;
    }>(
      `INSERT INTO events (id, title, description, category, venue, city, banner_url, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       RETURNING id, title, description, category, venue, city, banner_url, created_at`,
      [
        id,
        input.title.trim(),
        (input.description ?? '').trim(),
        input.category.trim(),
        input.venue.trim(),
        input.city.trim(),
        input.bannerUrl ?? null,
        input.createdBy ?? null,
      ]
    );

    const row = res.rows[0];
    return {
      id: row.id,
      title: row.title,
      description: row.description,
      category: row.category,
      venue: row.venue,
      city: row.city,
      bannerUrl: row.banner_url,
      createdAt: new Date(row.created_at).toISOString(),
    };
  }

  async createShowWithSeats(input: CreateShowInput) {
    if (input.rows.length === 0) {
      throw new BadRequestError('At least one seat row configuration is required');
    }

    const totalSeats = input.rows.reduce((sum, r) => sum + r.seatCount, 0);
    if (totalSeats <= 0 || totalSeats > 500) {
      throw new BadRequestError('Total seats per show must be between 1 and 500');
    }

    return this.db.withTransaction(async (client: DbClient) => {
      const eventCheck = await client.query<{ id: string }>(
        'SELECT id FROM events WHERE id = $1',
        [input.eventId]
      );
      if (eventCheck.rows.length === 0) {
        throw new NotFoundError('Event not found');
      }

      const showId = crypto.randomUUID();
      const showRes = await client.query<{
        id: string;
        event_id: string;
        screen_name: string;
        starts_at: Date | string;
        total_seats: number;
        status: string;
      }>(
        `INSERT INTO shows (id, event_id, screen_name, starts_at, total_seats, status)
         VALUES ($1, $2, $3, $4, $5, 'ACTIVE')
         RETURNING id, event_id, screen_name, starts_at, total_seats, status`,
        [showId, input.eventId, input.screenName.trim(), new Date(input.startsAt), totalSeats]
      );

      for (const rowCfg of input.rows) {
        const label = rowCfg.rowLabel.trim().toUpperCase();
        for (let num = 1; num <= rowCfg.seatCount; num++) {
          const seatCode = `${label}${num}`;
          await client.query(
            `INSERT INTO seats (id, show_id, row_label, seat_number, seat_code, tier, price_paise, status)
             VALUES ($1, $2, $3, $4, $5, $6, $7, 'AVAILABLE')`,
            [
              crypto.randomUUID(),
              showId,
              label,
              num,
              seatCode,
              rowCfg.tier,
              rowCfg.pricePaise,
            ]
          );
        }
      }

      const show = showRes.rows[0];
      return {
        id: show.id,
        eventId: show.event_id,
        screenName: show.screen_name,
        startsAt: new Date(show.starts_at).toISOString(),
        totalSeats: show.total_seats,
        status: show.status,
      };
    });
  }

  async getShowSeatMap(showId: string) {
    const showRes = await this.db.query<{
      id: string;
      event_id: string;
      event_title: string;
      venue: string;
      city: string;
      screen_name: string;
      starts_at: Date | string;
      total_seats: number;
      status: string;
    }>(
      `SELECT
         s.id,
         s.event_id,
         e.title AS event_title,
         e.venue,
         e.city,
         s.screen_name,
         s.starts_at,
         s.total_seats,
         s.status
       FROM shows s
       JOIN events e ON e.id = s.event_id
       WHERE s.id = $1`,
      [showId]
    );

    if (showRes.rows.length === 0) {
      throw new NotFoundError('Show not found');
    }

    const seatsRes = await this.db.query<{
      id: string;
      show_id: string;
      row_label: string;
      seat_number: number;
      seat_code: string;
      tier: SeatTier;
      price_paise: number;
      status: 'AVAILABLE' | 'LOCKED' | 'BOOKED';
      locked_by: string | null;
      lock_expires_at: Date | string | null;
    }>(
      `SELECT
         id, show_id, row_label, seat_number, seat_code, tier, price_paise,
         status, locked_by, lock_expires_at
       FROM seats
       WHERE show_id = $1
       ORDER BY row_label ASC, seat_number ASC`,
      [showId]
    );

    const nowMs = Date.now();
    const seats: SeatView[] = seatsRes.rows.map((seat) => {
      const expiresAtMs = seat.lock_expires_at ? new Date(seat.lock_expires_at).getTime() : 0;
      const isExpiredLock = seat.status === 'LOCKED' && expiresAtMs <= nowMs;

      return {
        id: seat.id,
        showId: seat.show_id,
        rowLabel: seat.row_label,
        seatNumber: seat.seat_number,
        seatCode: seat.seat_code,
        tier: seat.tier,
        pricePaise: seat.price_paise,
        status: isExpiredLock ? 'AVAILABLE' : seat.status,
        lockedBy: isExpiredLock ? null : seat.locked_by,
        lockExpiresAt:
          !isExpiredLock && seat.lock_expires_at
            ? new Date(seat.lock_expires_at).toISOString()
            : null,
      };
    });

    const show = showRes.rows[0];
    const summary = {
      total: seats.length,
      available: seats.filter((s) => s.status === 'AVAILABLE').length,
      locked: seats.filter((s) => s.status === 'LOCKED').length,
      booked: seats.filter((s) => s.status === 'BOOKED').length,
    };

    return {
      show: {
        id: show.id,
        eventId: show.event_id,
        eventTitle: show.event_title,
        venue: show.venue,
        city: show.city,
        screenName: show.screen_name,
        startsAt: new Date(show.starts_at).toISOString(),
        totalSeats: show.total_seats,
        status: show.status,
      },
      summary,
      seats,
    };
  }
}
