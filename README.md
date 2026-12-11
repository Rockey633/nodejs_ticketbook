# TicketLock — High-Concurrency Event Ticket Booking Engine (Node.js + TypeScript + Neon PostgreSQL)

A production-style ticket booking engine built with **Node.js**, **Express 5**, **TypeScript**, and **Neon Serverless PostgreSQL** designed to prevent double-booking and deadlocks under heavy concurrent traffic.

## Key Engineering Highlights

- **Atomic Seat Locking (`SELECT ... FOR UPDATE NOWAIT`)**: Acquires pessimistic row-level locks on requested seat rows in deterministic UUID order (`ORDER BY id ASC`) to prevent deadlocks and reject competing requests immediately with `409 Conflict`.
- **5-Minute TTL Hold + Background Sweeper**: Temporary `LOCKED` holds automatically expire after 300s via a background sweeper (with partial index `WHERE status = 'LOCKED'`) and real-time read filtering so abandoned carts never freeze inventory.
- **Idempotent Payment Confirmation (`Idempotency-Key`)**: Safe payment retries backed by a `SHA-256` request hash in `idempotency_keys`, transitioning bookings `PENDING → CONFIRMED` and generating verifiable QR code tickets (`qrcode`).
- **JWT Auth + RBAC + Sliding-Window Rate Limiter**: Role-based access control (`ADMIN` vs `USER`), Zod schema validation, Helmet security headers, and Swagger/OpenAPI docs at `/docs`.
- **Interactive Demo Dashboard**: Built-in live Seat Map UI at `/` with 10x parallel race-condition simulator.

---

## Architecture Overview

```mermaid
sequenceDiagram
    participant U1 as User A
    participant U2 as User B
    participant API as Express API
    participant DB as Neon PostgreSQL

    par Simultaneous Seat Lock
        U1->>API: POST /api/bookings/lock [A1]
        U2->>API: POST /api/bookings/lock [A1]
    end
    API->>DB: BEGIN + SELECT ... ORDER BY id FOR UPDATE NOWAIT
    DB-->>API: Row lock granted to User A
    DB-->>API: 55P03 lock_not_available -> User B
    API-->>U1: 201 Created (LOCKED, 5m TTL)
    API-->>U2: 409 Conflict
    U1->>API: POST /api/bookings/:id/confirm (Idempotency-Key)
    API->>DB: Verify lock_token & TTL -> BOOKED + QR Ticket
    API-->>U1: 200 OK (CONFIRMED)
```

---

## Neon DB Setup Guide

1. Create a free PostgreSQL database at [console.neon.tech](https://console.neon.tech).
2. Copy your connection string (`postgresql://neondb_owner:...@...neon.tech/neondb?sslmode=require`).
3. Update `.env` in the project root:
   ```env
   DATABASE_URL=postgresql://neondb_owner:YOUR_PASSWORD@YOUR_HOST.neon.tech/neondb?sslmode=require
   ```
4. Install dependencies, run migrations, and seed demo events/users:
   ```bash
   npm install
   npm run db:migrate
   npm run db:seed
   ```
5. Start the server:
   ```bash
   npm run dev
   ```
6. Open in browser:
   - **Live Seat Map UI:** `http://localhost:4000/`
   - **Swagger API Docs:** `http://localhost:4000/docs`
   - **Health Check:** `http://localhost:4000/health`

---

## Testing & Concurrency Verification

- Run automated unit + integration test suite (Vitest + Supertest):
  ```bash
  npm test
  ```
- Run live 20-request parallel race-condition test against your running server + Neon DB:
  ```bash
  npm run test:concurrency
  ```

---

## Resume Bullet Points (Ready to Use)

- **Built a high-concurrency event ticket booking engine** in Node.js, TypeScript, Express, and Neon PostgreSQL using `SELECT ... FOR UPDATE NOWAIT` with deterministic lock ordering to eliminate race conditions and deadlocks.
- **Implemented idempotent checkout & QR ticket generation** using `Idempotency-Key` request hashing, transactional booking state machines (`PENDING → CONFIRMED / EXPIRED / CANCELLED`), and a background TTL lock-expiry sweeper.
- **Secured & documented REST APIs** with JWT authentication, RBAC, sliding-window rate limiting, Zod validation, Swagger/OpenAPI (`/docs`), and automated concurrency tests via Vitest & Supertest.
