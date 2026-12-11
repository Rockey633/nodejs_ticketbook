import { Router } from 'express';
import { z } from 'zod';
import type { EventService } from '../services/event.service.js';
import { requireAuth, requireRole } from '../middleware/auth.middleware.js';

const createEventSchema = z.object({
  title: z.string().min(3).max(200),
  description: z.string().max(2000).optional(),
  category: z.string().min(2).max(60),
  venue: z.string().min(2).max(200),
  city: z.string().min(2).max(100),
  bannerUrl: z.string().url().optional(),
});

const createShowSchema = z.object({
  screenName: z.string().min(2).max(100),
  startsAt: z.string().datetime(),
  rows: z
    .array(
      z.object({
        rowLabel: z.string().min(1).max(10),
        seatCount: z.number().int().min(1).max(50),
        tier: z.enum(['VIP', 'PREMIUM', 'REGULAR']),
        pricePaise: z.number().int().min(0),
      })
    )
    .min(1),
});

export function createEventRouter(eventService: EventService): Router {
  const router = Router();

  router.get('/events', async (_req, res, next) => {
    try {
      const events = await eventService.listEvents();
      res.json({ events });
    } catch (err) {
      next(err);
    }
  });

  router.post('/events', requireAuth, requireRole('ADMIN'), async (req, res, next) => {
    try {
      const payload = createEventSchema.parse(req.body);
      const event = await eventService.createEvent({
        ...payload,
        createdBy: req.user!.sub,
      });
      res.status(201).json({ event });
    } catch (err) {
      next(err);
    }
  });

  router.post(
    '/events/:eventId/shows',
    requireAuth,
    requireRole('ADMIN'),
    async (req, res, next) => {
      try {
        const eventId = z.string().uuid().parse(req.params.eventId);
        const payload = createShowSchema.parse(req.body);
        const show = await eventService.createShowWithSeats({
          eventId,
          ...payload,
        });
        res.status(201).json({ show });
      } catch (err) {
        next(err);
      }
    }
  );

  router.get('/shows/:showId/seats', async (req, res, next) => {
    try {
      const showId = z.string().uuid().parse(req.params.showId);
      const data = await eventService.getShowSeatMap(showId);
      res.json(data);
    } catch (err) {
      next(err);
    }
  });

  return router;
}
