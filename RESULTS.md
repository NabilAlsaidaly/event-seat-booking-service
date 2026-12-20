# Verification · 20 December 2026

## Docker Compose on a fresh runner

[GitHub Actions run 50650855105](https://github.com/NabilAlsaidaly/event-seat-booking-service/actions/runs/50650855105) checked out commit 1d16a34 and ran `docker compose up -d --build` on Ubuntu. The HTTP probes for the API and Next.js passed. The test and load commands ran inside api1 through nginx. Below is the terminal output with CI timestamps removed.

### Docker load output

```json
{
  "users": 1000,
  "lastUserStartMs": 2661,
  "confirmedBookings": 213,
  "seatsBooked": 386,
  "doubleBookingsFound": 0,
  "failedRequests": {
    "SEAT_UNAVAILABLE": 787
  },
  "requestsByInstance": {
    "api2": 606,
    "api1": 607
  },
  "p95Ms": 293,
  "totalRunMs": 2968
}
```

All 1,000 buyers started within 2.661 seconds. Of their 1,000 hold requests, 787 conflicted with other seat claims. The other 213 buyers confirmed 386 seats. All 1,213 requests reached one of the two API instances. The database audit found zero duplicate seat claims.

### Docker test output

```text
✔ Seed, clock, live database and Redis (70.540597ms)
✔ T1 • 200 buyers, both APIs, one seat (684.90229ms)
✔ T2 • 50 confirm vs expiry races at the database deadline (1305.522385ms)
ℹ 25 confirmed, 25 expired
✔ T3 • hard exit after the first offer write, restart and compete for the same job (259.526685ms)
✔ T4 • ten successful holds, five throttled across both APIs (77.052676ms)
✔ T5 • concurrent replays, changed payload, ownership and confirm replay (27.123777ms)
✔ All-or-nothing, one active hold and real cancellation to waitlist handoff (139.95103ms)
✔ Validation, failed replay, 24-hour key reuse and six-seat boundary (24.244549ms)
ℹ tests 8
ℹ suites 0
ℹ pass 8
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 2691.266551
```

## Earlier native-process checks

These are measured native-process results. PostgreSQL 17.12, Redis 7.4.2, nginx 1.26.3, Node 24.24.0, two NestJS instances and two workers ran on the same host. The local nginx upstream used loopback addresses on ports 8081 and 8082. The API entry point remained port 8080. Docker Compose configuration validation passed. No Docker daemon was available for a container run.

### Native integration run

```text
✔ Seed, clock, live database and Redis (189.81593ms)
✔ T1 • 200 buyers, both APIs, one seat (6687.184114ms)
✔ T2 • 50 confirm vs expiry races at the database deadline (4072.053239ms)
ℹ 24 confirmed, 26 expired
✔ T3 • hard exit after the first offer write, restart and compete for the same job (1244.001632ms)
✔ T4 • ten successful holds, five throttled across both APIs (579.849138ms)
✔ T5 • concurrent replays, changed payload, ownership and confirm replay (85.400668ms)
✔ All-or-nothing, one active hold and real cancellation to waitlist handoff (364.017078ms)
✔ Validation, failed replay, 24-hour key reuse and six-seat boundary (289.376297ms)
ℹ tests 8
ℹ suites 0
ℹ pass 8
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 14236.565333
```

### Native load output after migration 002

```json
{
  "users": 1000,
  "lastUserStartMs": 24361,
  "confirmedBookings": 207,
  "seatsBooked": 387,
  "doubleBookingsFound": 0,
  "failedRequests": {
    "SEAT_UNAVAILABLE": 793
  },
  "requestsByInstance": {
    "api1": 604,
    "api2": 603
  },
  "p95Ms": 7416,
  "totalRunMs": 30610
}
```

The run included 1,000 holds and 207 confirmations. All 793 failures were conflicts on the shared opening snapshot. The database audit expanded every confirmed seat list and grouped it by seat ID. The last user began within the first minute. The response time includes the time spent waiting for the event lock.

### Native load output before migration 002

Before the JSON replay migration, with different random seat choices, the same harness returned the following.

```json
{
  "users": 1000,
  "lastUserStartMs": 19124,
  "confirmedBookings": 206,
  "seatsBooked": 383,
  "doubleBookingsFound": 0,
  "failedRequests": {
    "SEAT_UNAVAILABLE": 794
  },
  "requestsByInstance": {
    "api2": 603,
    "api1": 603
  },
  "p95Ms": 2641,
  "totalRunMs": 21216
}
```

The runs used separate fresh databases. Host activity varied, including a clean dependency installation overlapping the final load run. These figures are observations from the development environment. The two samples cannot isolate the effect of the migration on latency.

## Browser check

Two independent Chromium contexts used the production Next.js build. One user held A-1-1. A second user on a 390 px Arabic page saw it as held and joined the waitlist. Cancellation by the first user produced a live offer for the second user, who confirmed it. The booking and Arabic selection survived a page reload.
