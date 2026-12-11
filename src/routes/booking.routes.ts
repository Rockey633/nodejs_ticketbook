import { Router } from 'express';
import { z } from 'zod';
import type { BookingService } from '../services/booking.service.js';
import { requireAuth } from '../middleware/auth.middleware.js';
import { BadRequestError } from '../utils/errors.js';

const lockSeatsSchema = z.object({
  showId: z.string().uuid(),
  seatIds: z.array(z.string().uuid()).min(1).max(10),
});

const confirmBookingSchema = z.object({
  lockToken: z.string().uuid(),
  paymentMethod: z.enum(['CARD', 'UPI', 'NETBANKING', 'WALLET']).optional(),
});

export function createBookingRouter(bookingService: BookingService): Router {
  const router = Router();

  router.use(requireAuth);

  router.post('/lock', async (req, res, next) => {
    try {
      const payload = lockSeatsSchema.parse(req.body);
      const result = await bookingService.lockSeats({
        userId: req.user!.sub,
        showId: payload.showId,
        seatIds: payload.seatIds,
      });
      res.status(201).json({ booking: result });
    } catch (err) {
      next(err);
    }
  });

  router.post('/:bookingId/confirm', async (req, res, next) => {
    try {
      const bookingId = z.string().uuid().parse(req.params.bookingId);
      const idempotencyKey = req.header('Idempotency-Key')?.trim();
      if (!idempotencyKey || idempotencyKey.length < 8) {
        throw new BadRequestError(
          'Idempotency-Key header (min 8 chars) is required to confirm payment safely'
        );
      }

      const payload = confirmBookingSchema.parse(req.body);
      const result = await bookingService.confirmBooking({
        bookingId,
        userId: req.user!.sub,
        lockToken: payload.lockToken,
        paymentMethod: payload.paymentMethod,
        idempotencyKey,
      });

      if (result.idempotentReplay) {
        res.setHeader('X-Idempotent-Replay', 'true');
      }
      res.status(200).json({
        idempotentReplay: result.idempotentReplay,
        booking: result.booking,
      });
    } catch (err) {
      next(err);
    }
  });

  router.post('/:bookingId/release', async (req, res, next) => {
    try {
      const bookingId = z.string().uuid().parse(req.params.bookingId);
      const result = await bookingService.releaseBooking({
        bookingId,
        userId: req.user!.sub,
      });
      res.status(200).json({ booking: result });
    } catch (err) {
      next(err);
    }
  });

  router.get('/my', async (req, res, next) => {
    try {
      const bookings = await bookingService.listUserBookings(req.user!.sub);
      res.json({ bookings });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
