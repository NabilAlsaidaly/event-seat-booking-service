# Summer Concert seat booking

One event, five sections and 500 seats. Pick up to six seats, hold them for ten minutes and confirm them. Open a second browser profile with a different name to try a waitlist offer.

[Design and tradeoffs](DESIGN.md) · [AI coding session](AI_SESSION.md) · [Recorded checks](RESULTS.md)

## Run

From a fresh clone with Docker Compose v2, run the following in the repository root.

```sh
docker compose up
```

The build installs locked npm dependencies and compiles NestJS and Next.js. The setup container migrates PostgreSQL and inserts missing seed records, then exits successfully. Two Node API processes and two workers share PostgreSQL and Redis. Nginx waits for the APIs. Open [the concert](http://localhost:3000) once the web service is ready. Ports 3000, 8080 and 5432 must be free. No external API or credentials are required.

```sh
curl -H "X-User-Id: sam" http://localhost:8080/health
curl -H "X-User-Id: sam" http://localhost:8080/events/1/seats
```

## Verify

Use a fresh disposable event, before making manual bookings. Run these in a second terminal. The test runner talks to nginx, including when started inside api1. Test fixtures use a random user prefix and are removed after the suite. **Load testing creates permanent bookings.**

```sh
docker compose exec -T api1 npm test
docker compose exec -T api1 npm run load
```

Alternatively use Node 24 on the host with the Compose services running. Run `npm ci`, `npm run build`, then `npm test` and `npm run load`. The host defaults connect to localhost. To discard **all** data in this disposable Compose project, run `docker compose down -v`. The next startup will create a fresh event.

- T1 checks both instance headers, one success and 199 conflicts.
- T2 queues a real HTTP confirmation and the expiry transaction behind a lock, moves the database deadline to either side of the race and checks both ownership and booking rows 50 times.
- T3 uses an isolated schema on the same PostgreSQL server. A child process runs the worker transaction and exits after inserting an offer. Two replacements race to recover it. The oldest request is too large, and the next eligible user must get adjacent seats exactly once.
- T4 cancels each successful hold to isolate the shared rate limit from the one-active-hold rule. T5 races two copies of a request, checks key misuse, then retries confirmation.
- The load runner gives 1,000 users one shared opening snapshot. Each chooses one to four distinct random seats. Up to 100 buyers run concurrently. All successful holds proceed to confirmation. The report counts seats sold by this run and checks all booking claims directly in PostgreSQL. HTTP timings include conflicts and confirmations.

## Assumptions

- The event ID is 1. User names are case-sensitive identifiers. There is no authentication. The browser encodes Unicode names in X-User-Id and marks them with X-Name-Encoding set to percent. Without a name, a read-only preview is shown. Avoid personal data.
- The page polls every 900 ms after a completed read. A full snapshot is simple to recover after disconnects and small at this venue size. Under ordinary local latency changes appear within two seconds. Slow connections or throttled background tabs can take longer. The timer uses the database time in /me.
- Each release triggers one first-fit offer per affected section using its entire free inventory. A user with an active hold stays queued but is ineligible for another. Remaining seats are available for sale. A new entry waits for the next release. Positions count waiting entries only. Leaving the queue is idempotent.
- Keys are scoped to a user for 24 hours. Method, path and canonical JSON identify a request. Keys are nonblank and limited to 512 bytes. Replays include application errors and do not consume additional rate quota. A client making a new attempt after a 429 should use a new key. The quota counts new hold attempts, including conflicts. Infrastructure errors are retryable.
- PostgreSQL is the source of truth. The durable work queue lives in the same database as the seats, so no queue broker handoff is needed. Workers retry rolled-back work. See DESIGN.md for the contention cost.

## Where the AI was wrong

1. The initial Codex implementation kept cached responses in JSONB. Deep equality passed, but a stricter T5 check comparing serialized responses showed that the replay moved status before seatIds. Migration 002 changes result storage to JSON. The regression check now covers both structure and property order.
2. The first race harness issued ROLLBACK after a successful COMMIT. PostgreSQL logged a warning on every iteration even though all assertions passed. The harness now rolls back only on an exception and always releases the connection.
3. The first local nginx check started before the two APIs were listening. Nginx temporarily marked both upstreams unavailable. The Compose proxy depends on two healthy API checks, and the native test harness waited for startup before running the suite.

## Limits and next steps

The authoring environment lacked a Docker daemon. Compose configuration was validated and the actual services were run as native processes. A subsequent [GitHub Actions run](https://github.com/NabilAlsaidaly/event-seat-booking-service/actions/runs/50650855105) built the full stack from a clean checkout, reached both HTTP services, passed all eight integration tests and exercised 1,000 buyers with zero duplicate bookings. Payments, accounts, email and deployment are outside scope. The next steps would be measuring release lag under a sustained burst and replacing the event-wide lock only after testing a finer locking scheme against these same races.
