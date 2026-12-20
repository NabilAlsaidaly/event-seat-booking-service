import { call, pool, run, hold, confirm } from "./client.mjs";

const times = [],
  failures = {},
  instances = {};
let lastStart = 0,
  confirmed = 0;
async function measure(fn) {
  const start = performance.now();
  try {
    const r = await fn();
    instances[r.instance] = (instances[r.instance] || 0) + 1;
    if (r.status < 300) return r.body;
    const code = r.body.error.code;
    failures[code] = (failures[code] || 0) + 1;
  } catch (e) {
    failures.NETWORK = (failures.NETWORK || 0) + 1;
  } finally {
    times.push(performance.now() - start);
  }
}

try {
  const snapshot = await call("load-" + run, "/events/1/seats");
  const free = snapshot.body
    .filter((s) => s.status === "free")
    .map((s) => s.seatId);
  if (!free.length) throw Error("Use a concert with some free seats");
  const start = performance.now();
  const attempts = Array.from({ length: 1000 }, (_, i) => {
    const count = 1 + Math.floor(Math.random() * Math.min(4, free.length));
    const ids = new Set();
    while (ids.size < count)
      ids.add(free[Math.floor(Math.random() * free.length)]);
    return { user: "load-" + run + "-" + i, ids: [...ids] };
  });
  // All buyers see the same opening inventory. Limit TCP fanout to avoid
  // exhausting the proxy's connections on small Docker installations.
  let next = 0;
  await Promise.all(
    Array.from({ length: 100 }, async () => {
      while (next < attempts.length) {
        const { user, ids } = attempts[next++];
        lastStart = performance.now() - start;
        const h = await measure(() => hold(user, ids, "reserve"));
        if (h && (await measure(() => confirm(user, h.holdId, "buy"))))
          confirmed++;
      }
    }),
  );
  // Expand the original seats independently of the unique booked_seats index.
  const {
    rows: [stats],
  } = await pool.query(
    `WITH sold AS (
   SELECT user_id,unnest(seat_ids) AS seat FROM bookings b JOIN holds h ON h.id=b.hold_id
 ) SELECT count(*) FILTER(WHERE user_id LIKE $1)::int AS "seatsBooked",
 (SELECT count(*)::int FROM (SELECT seat FROM sold GROUP BY seat HAVING count(*)>1) d) AS "doubleBookingsFound" FROM sold`,
    ["load-" + run + "-%"],
  );
  times.sort((a, b) => a - b);
  console.log(
    JSON.stringify(
      {
        users: 1000,
        lastUserStartMs: Math.round(lastStart),
        confirmedBookings: confirmed,
        ...stats,
        failedRequests: failures,
        requestsByInstance: instances,
        p95Ms: Math.ceil(times[Math.ceil(times.length * 0.95) - 1]),
        totalRunMs: Math.round(performance.now() - start),
      },
      null,
      2,
    ),
  );
  if (
    stats.doubleBookingsFound ||
    lastStart >= 60000 ||
    !confirmed ||
    Object.keys(failures).some((k) => k !== "SEAT_UNAVAILABLE")
  )
    process.exitCode = 1;
} finally {
  await pool.end();
}
