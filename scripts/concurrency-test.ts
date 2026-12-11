/**
 * Live Concurrency Stress Test against running TicketLock API + Neon DB.
 * Usage:
 *   1. Ensure Neon DB is migrated & seeded (`npm run db:migrate` && `npm run db:seed`)
 *   2. Start server (`npm run dev`)
 *   3. Run `npm run test:concurrency`
 */

const BASE_URL = process.env.BASE_URL ?? 'http://localhost:4000';
const CONCURRENT_REQUESTS = 20;

async function login(email: string, password: string): Promise<string> {
  const res = await fetch(`${BASE_URL}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  if (!res.ok) {
    throw new Error(`Login failed for ${email}: ${res.status} ${await res.text()}`);
  }
  const data = (await res.json()) as { token: string };
  return data.token;
}

async function main() {
  console.log(`[Concurrency Test] Target: ${BASE_URL}`);

  const [aliceToken, bobToken] = await Promise.all([
    login('alice@ticketlock.dev', 'User@123'),
    login('bob@ticketlock.dev', 'User@123'),
  ]);

  const eventsRes = await fetch(`${BASE_URL}/api/events`);
  const eventsData = (await eventsRes.json()) as {
    events: Array<{ shows: Array<{ id: string }> }>;
  };

  const showId = eventsData.events[0]?.shows[0]?.id;
  if (!showId) {
    throw new Error('No seeded show found. Run `npm run db:seed` first.');
  }

  const seatsRes = await fetch(`${BASE_URL}/api/shows/${showId}/seats`);
  const seatsData = (await seatsRes.json()) as {
    seats: Array<{ id: string; seatCode: string; status: string }>;
  };

  const targetSeat = seatsData.seats.find((s) => s.status === 'AVAILABLE');
  if (!targetSeat) {
    throw new Error('No AVAILABLE seat found to test concurrency.');
  }

  console.log(
    `[Concurrency Test] Firing ${CONCURRENT_REQUESTS} simultaneous lock requests for seat ${targetSeat.seatCode} (${targetSeat.id})...`
  );

  const requests = Array.from({ length: CONCURRENT_REQUESTS }, (_, idx) => {
    const token = idx % 2 === 0 ? aliceToken : bobToken;
    return fetch(`${BASE_URL}/api/bookings/lock`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ showId, seatIds: [targetSeat.id] }),
    }).then(async (r) => ({
      status: r.status,
      body: await r.json(),
    }));
  });

  const results = await Promise.all(requests);
  const winners = results.filter((r) => r.status === 201);
  const conflicts = results.filter((r) => r.status === 409);
  const unexpected = results.filter((r) => r.status !== 201 && r.status !== 409);

  console.log(`[Concurrency Test] Results:`);
  console.log(`  201 Created (Won Lock): ${winners.length}`);
  console.log(`  409 Conflict (Blocked): ${conflicts.length}`);
  console.log(`  Unexpected status:      ${unexpected.length}`);

  if (winners.length !== 1 || unexpected.length > 0) {
    console.error('[Concurrency Test] FAILED: Expected exactly 1 winner and 0 unexpected statuses.');
    process.exit(1);
  }

  // Clean up by releasing the winning hold so the seat stays reusable
  const winningBookingId = (winners[0].body as { booking: { bookingId: string } }).booking
    .bookingId;
  const winnerToken = results.findIndex((r) => r.status === 201) % 2 === 0 ? aliceToken : bobToken;

  await fetch(`${BASE_URL}/api/bookings/${winningBookingId}/release`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${winnerToken}` },
  });

  console.log('[Concurrency Test] PASSED: Zero double-bookings under parallel contention!');
}

main().catch((err) => {
  console.error('[Concurrency Test] Error:', err);
  process.exit(1);
});
