export const openApiSpec = {
  openapi: '3.0.3',
  info: {
    title: 'TicketLock — High-Concurrency Event Booking Engine',
    version: '1.0.0',
    description:
      'Production-style Node.js + Neon PostgreSQL ticket booking engine with atomic row-level seat locking (SELECT ... FOR UPDATE NOWAIT), TTL lock expiry sweeper, idempotent payment confirmation, and QR ticket generation.',
  },
  servers: [{ url: '/', description: 'Current Server' }],
  components: {
    securitySchemes: {
      bearerAuth: {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'JWT',
      },
    },
  },
  paths: {
    '/health': {
      get: {
        summary: 'Service & Neon DB health check',
        tags: ['System'],
        responses: {
          '200': { description: 'Healthy' },
          '503': { description: 'Database unavailable' },
        },
      },
    },
    '/api/auth/register': {
      post: {
        summary: 'Register a new user',
        tags: ['Auth'],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['name', 'email', 'password'],
                properties: {
                  name: { type: 'string', example: 'Rohan Mehta' },
                  email: { type: 'string', example: 'rohan@example.com' },
                  password: { type: 'string', example: 'StrongPass@123' },
                },
              },
            },
          },
        },
        responses: {
          '201': { description: 'User registered with JWT token' },
          '409': { description: 'Email already exists' },
        },
      },
    },
    '/api/auth/login': {
      post: {
        summary: 'Login and obtain JWT token',
        tags: ['Auth'],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['email', 'password'],
                properties: {
                  email: { type: 'string', example: 'alice@ticketlock.dev' },
                  password: { type: 'string', example: 'User@123' },
                },
              },
            },
          },
        },
        responses: {
          '200': { description: 'Authenticated' },
          '401': { description: 'Invalid credentials' },
        },
      },
    },
    '/api/events': {
      get: {
        summary: 'List all events with shows and live seat counts',
        tags: ['Events'],
        responses: { '200': { description: 'List of events' } },
      },
      post: {
        summary: 'Create a new event (Admin only)',
        tags: ['Events'],
        security: [{ bearerAuth: [] }],
        responses: {
          '201': { description: 'Event created' },
          '403': { description: 'Admin role required' },
        },
      },
    },
    '/api/shows/{showId}/seats': {
      get: {
        summary: 'Get real-time seat map for a show',
        tags: ['Events'],
        parameters: [
          {
            name: 'showId',
            in: 'path',
            required: true,
            schema: { type: 'string', format: 'uuid' },
          },
        ],
        responses: {
          '200': { description: 'Seat map and availability summary' },
          '404': { description: 'Show not found' },
        },
      },
    },
    '/api/bookings/lock': {
      post: {
        summary: 'Atomically lock seats for 5 minutes (FOR UPDATE NOWAIT)',
        tags: ['Bookings'],
        security: [{ bearerAuth: [] }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['showId', 'seatIds'],
                properties: {
                  showId: { type: 'string', format: 'uuid' },
                  seatIds: {
                    type: 'array',
                    items: { type: 'string', format: 'uuid' },
                  },
                },
              },
            },
          },
        },
        responses: {
          '201': { description: 'Seats locked & PENDING booking created' },
          '409': { description: 'Seat already locked or booked' },
        },
      },
    },
    '/api/bookings/{bookingId}/confirm': {
      post: {
        summary: 'Confirm booking idempotently and issue QR ticket',
        tags: ['Bookings'],
        security: [{ bearerAuth: [] }],
        parameters: [
          {
            name: 'bookingId',
            in: 'path',
            required: true,
            schema: { type: 'string', format: 'uuid' },
          },
          {
            name: 'Idempotency-Key',
            in: 'header',
            required: true,
            schema: { type: 'string', minLength: 8 },
          },
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['lockToken'],
                properties: {
                  lockToken: { type: 'string', format: 'uuid' },
                  paymentMethod: {
                    type: 'string',
                    enum: ['CARD', 'UPI', 'NETBANKING', 'WALLET'],
                  },
                },
              },
            },
          },
        },
        responses: {
          '200': { description: 'Booking confirmed with QR code' },
          '409': { description: 'Lock expired or already processed' },
        },
      },
    },
    '/api/bookings/{bookingId}/release': {
      post: {
        summary: 'Cancel pending booking and release locked seats early',
        tags: ['Bookings'],
        security: [{ bearerAuth: [] }],
        parameters: [
          {
            name: 'bookingId',
            in: 'path',
            required: true,
            schema: { type: 'string', format: 'uuid' },
          },
        ],
        responses: { '200': { description: 'Seats released' } },
      },
    },
    '/api/bookings/my': {
      get: {
        summary: 'List current user bookings',
        tags: ['Bookings'],
        security: [{ bearerAuth: [] }],
        responses: { '200': { description: 'Booking history' } },
      },
    },
  },
};
