# What makes a seat sale final?

## One event, one order of writes

Both API replicas and both workers acquire the same transaction-scoped PostgreSQL advisory lock before changing inventory. The next SQL statement under READ COMMITTED sees the previous writer's commit. Holding six seats checks all six first and updates only unowned rows. An unexpected update count rolls the transaction back. Readers use ordinary MVCC snapshots.

Each seat has a single owner pointer. Confirmation keeps that pointer, creates one booking per hold and records each booked seat under a unique primary key. A partial unique index allows only one active hold per user. Historical seat lists are immutable in the application. Only an active hold can release seats. A second confirmation cannot create another booking.

The decision point for confirm is the database clock check **after** acquiring the event lock. A time equal to the deadline counts as expired. If confirmation wins, workers see a confirmed hold. Otherwise the worker or the late request expires it. The deadline stays exact even if a worker runs late. Public reads hide overdue holds and new sales process overdue work before assigning seats.

## Recovering without a distributed commit

A cancellation writes a release job in the same transaction that frees seats. Expiry workers can perform both steps together. Two workers poll every 100 ms. After acquiring the lock each re-reads current work. The candidate query skips people who already hold seats and chooses the earliest request that fits. A sorted scan prefers consecutive seat numbers in one row. An offer, seat assignments, the queue transition and job removal all commit together. A lost connection before commit rolls these changes back, so another worker can retry. A unique entry reference prevents two offers. The guarantee concerns committed effects. Several attempts may run.

A direct sale also drains pending work under the lock so polling latency cannot let a buyer jump the queue. Redis runs an atomic sliding window using its own clock. A saved idempotent result bypasses admission. Redis may count an attempt even if PostgreSQL later rolls back. The two stores never need to agree on seat ownership.

## What breaks at 200,000 buyers?

A single writer makes the 500-seat event easy to audit. At 50,000 seats, full-map polling would saturate bandwidth, and the event lock would queue unrelated writes behind one another. Even a 5 ms critical section allows roughly 200 writes per second before queueing.

First, admit bounded batches from a waiting room and shed excess load before the database pool. Cache public section maps and send versioned deltas, with a private overlay for the buyer's own holds. Then replace the event lock with a stable lock order across users, sections and seats. Re-check availability after locking and keep multi-section purchases atomic. Partition work by event and section. Replay the race and crash tests for each change.

I rejected Redis leases as the seat authority. A paused process could resume after lease expiry and write stale state. PostgreSQL already owns the durable booking and can enforce the invariant in the same commit.

## Operations

Page immediately for duplicate seat claims, confirmed holds without matching bookings or repeated worker crashes. Track remaining inventory, offer delay, oldest overdue hold, queue depth, database pool wait, lock wait, Redis latency, HTTP p95 and error rates by code. Investigate sustained release lag above two seconds or increasing 5xx rates. Separate expected seat conflicts from service failures.
