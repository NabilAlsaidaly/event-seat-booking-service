import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync, readdirSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { call, pool, run, hold, confirm, cancel } from "./client.mjs";
import inventory from "../dist/inventory.js";
import db from "../dist/db.js";

const name = (i) => "test-" + run + "-" + i;
const both = (rs) =>
  assert.deepEqual([...new Set(rs.map((r) => r.instance))].sort(), [
    "api1",
    "api2",
  ]);
after(async () => {
  try {
    await db.transaction(async (c) => {
      await db.lockEvent(c);
      // Delete only the fixtures created by this run.
      const ids = [name("") + "%"];
      const holds = "SELECT id FROM holds WHERE user_id LIKE $1";
      await c.query(
        "DELETE FROM booked_seats WHERE booking_id IN (SELECT id FROM bookings WHERE hold_id IN (" +
          holds +
          "))",
        ids,
      );
      await c.query(
        "DELETE FROM bookings WHERE hold_id IN (" + holds + ")",
        ids,
      );
      await c.query(
        "UPDATE seats SET hold_id=NULL WHERE hold_id IN (" + holds + ")",
        ids,
      );
      await c.query(
        "DELETE FROM releases WHERE hold_id IN (" + holds + ")",
        ids,
      );
      for (const table of ["holds", "waitlist", "replays"])
        await c.query("DELETE FROM " + table + " WHERE user_id LIKE $1", ids);
    });
  } finally {
    await Promise.all([pool.end(), db.pool.end()]);
  }
});

test("Seed, clock, live database and Redis", async () => {
  assert.deepEqual((await call(name(0), "/health")).body, {
    database: true,
    redis: true,
  });
  assert.equal(
    (await call(name(0), "/events/1")).body.startsAt,
    "2027-06-20T17:00:00.000Z",
  );
  const seats = (await call(name(0), "/events/1/seats")).body;
  assert.equal(seats.length, 500);
  assert.ok(
    seats.every((s) => s.status === "free"),
    "Use a clean disposable concert for the tests",
  );
});

test("T1 • 200 buyers, both APIs, one seat", async () => {
  const results = await Promise.all(
    Array.from({ length: 200 }, (_, i) => hold(name(i), ["A-1-1"])),
  );
  both(results);
  const winner = results.findIndex((r) => r.status === 201);
  assert.equal(results.filter((r) => r.status === 201).length, 1);
  assert.equal(
    results.filter(
      (r) => r.status === 409 && r.body.error.code === "SEAT_UNAVAILABLE",
    ).length,
    199,
  );
  assert.equal(
    (await cancel(name(winner), results[winner].body.holdId)).status,
    204,
  );
});

test("T2 • 50 confirm vs expiry races at the database deadline", async (t) => {
  let confirmed = 0;
  for (let i = 0; i < 50; i++) {
    const user = name("race" + i),
      seat = "B-" + (1 + Math.floor(i / 10)) + "-" + ((i % 10) + 1);
    const request = await hold(user, [seat]);
    assert.equal(request.status, 201);
    const id = request.body.holdId;
    // Queue the real confirm handler and production expiry transaction behind
    // the same barrier. Alternate sides of the deadline using database time.
    const client = await pool.connect();
    let response, worker;
    try {
      await client.query("BEGIN");
      await db.lockEvent(client);
      response = confirm(user, id);
      worker = inventory.tick();
      await delay(12);
      await client.query(
        `WITH t AS (SELECT clock_timestamp()+$2::int*interval '1 ms' AS at)
       UPDATE holds SET expires_at=t.at,created_at=t.at-interval '10 minutes' FROM t WHERE id=$1`,
        [id, i % 2 ? 40 : -1],
      );
      await client.query("COMMIT");
    } catch (e) {
      await client.query("ROLLBACK");
      throw e;
    } finally {
      client.release();
    }
    const [r] = await Promise.all([response, worker]);
    const {
      rows: [state],
    } = await pool.query(
      `SELECT h.status,s.hold_id AS owner,b.id AS booking,bs.seat_id AS seat
    FROM holds h JOIN seats s ON s.id=$2 LEFT JOIN bookings b ON b.hold_id=h.id
    LEFT JOIN booked_seats bs ON bs.booking_id=b.id WHERE h.id=$1`,
      [id, seat],
    );
    if (r.status === 200) {
      confirmed++;
      assert.deepEqual(state, {
        status: "confirmed",
        owner: id,
        booking: r.body.bookingId,
        seat,
      });
    } else {
      assert.equal(r.status, 409);
      assert.equal(r.body.error.code, "HOLD_EXPIRED");
      assert.deepEqual(state, {
        status: "expired",
        owner: null,
        booking: null,
        seat: null,
      });
    }
  }
  t.diagnostic(confirmed + " confirmed, " + (50 - confirmed) + " expired");
  assert.ok(confirmed < 50);
});

test("T3 • hard exit after the first offer write, restart and compete for the same job", async () => {
  // Isolate only this crash fixture so the regular workers cannot take it first.
  const schema = "crash_" + run;
  const c = await pool.connect();
  try {
    await c.query("CREATE SCHEMA " + schema);
    await c.query("SET search_path TO " + schema);
    for (const file of readdirSync("migrations").sort())
      await c.query(readFileSync("migrations/" + file, "utf8"));
    await c.query(readFileSync("seed.sql", "utf8"));
    await c.query(`DELETE FROM seats WHERE section='C' AND id NOT IN ('C-1-1','C-1-2','C-1-4');
   INSERT INTO holds(user_id,seat_ids,status,created_at,expires_at)
   VALUES('seller',ARRAY['C-1-1','C-1-2'],'cancelled',now(),now()+interval '10 minutes');
   INSERT INTO releases(section,hold_id) SELECT 'C',id FROM holds;
   INSERT INTO waitlist(user_id,section,count) VALUES ('too-large','C',4),('first','C',2),('second','C',2)`);
    async function child(crash) {
      const script =
        "const {tick}=require('./dist/inventory');tick(" +
        (crash ? "()=>process.exit(73)" : "") +
        ").then(()=>process.exit(0))";
      const p = spawn(process.execPath, ["-e", script], {
        env: { ...process.env, PGOPTIONS: "-c search_path=" + schema },
        stdio: "inherit",
      });
      return (await once(p, "exit"))[0];
    }
    assert.equal(await child(true), 73);
    assert.equal((await c.query("SELECT * FROM releases")).rowCount, 1);
    assert.equal(
      (await c.query("SELECT * FROM holds WHERE status='active'")).rowCount,
      0,
    );
    assert.deepEqual(await Promise.all([child(false), child(false)]), [0, 0]);
    assert.equal((await c.query("SELECT * FROM releases")).rowCount, 0);
    assert.deepEqual(
      (
        await c.query(`SELECT h.user_id,h.entry_id,h.seat_ids,array_agg(s.id ORDER BY s.id) AS owned
      FROM holds h JOIN seats s ON h.id=s.hold_id GROUP BY h.id`)
      ).rows,
      [
        {
          user_id: "first",
          entry_id: 2,
          seat_ids: ["C-1-1", "C-1-2"],
          owned: ["C-1-1", "C-1-2"],
        },
      ],
    );
    assert.deepEqual(
      (await c.query("SELECT status FROM waitlist ORDER BY id")).rows.map(
        (x) => x.status,
      ),
      ["waiting", "offered", "waiting"],
    );
  } finally {
    await c.query("DROP SCHEMA " + schema + " CASCADE");
    c.release(true);
  }
});

test("T4 • ten successful holds, five throttled across both APIs", async () => {
  const u = name("quota"),
    rs = [];
  for (let i = 0; i < 15; i++) {
    const r = await hold(u, ["D-1-1"]);
    rs.push(r);
    if (i < 10) {
      assert.equal(r.status, 201);
      assert.equal((await cancel(u, r.body.holdId)).status, 204);
    } else {
      assert.equal(r.status, 429);
      assert.ok(+r.retry > 0 && +r.retry <= 60);
    }
    // Vary the round-robin phase of hold requests.
    if (i === 4) await call(u, "/me");
  }
  both(rs.slice(0, 10));
  both(rs.slice(10));
});

test("T5 • concurrent replays, changed payload, ownership and confirm replay", async () => {
  const u = name("retry");
  const [a, b] = await Promise.all([
    hold(u, ["E-1-1"], "same"),
    hold(u, ["E-1-1"], "same"),
  ]);
  assert.equal(a.status, 201);
  assert.equal(b.status, 201);
  assert.deepEqual(a.body, b.body);
  assert.equal(JSON.stringify(a.body), JSON.stringify(b.body));
  assert.equal(
    (await pool.query("SELECT * FROM holds WHERE user_id=$1", [u])).rowCount,
    1,
  );
  assert.equal((await hold(u, ["E-1-2"], "same")).status, 422);
  assert.equal((await confirm(name("other"), a.body.holdId)).status, 404);
  const booked = await confirm(u, a.body.holdId, "buy");
  assert.equal(booked.status, 200);
  assert.deepEqual((await confirm(u, a.body.holdId, "buy")).body, booked.body);
});

test("All-or-nothing, one active hold and real cancellation to waitlist handoff", async () => {
  const a = name("one"),
    b = name("two"),
    c = name("three");
  const r = await hold(a, ["A-1-1", "A-1-2"]);
  assert.equal(r.status, 201);
  assert.equal(
    (await hold(a, ["A-1-3"])).body.error.code,
    "ACTIVE_HOLD_EXISTS",
  );
  assert.deepEqual((await hold(b, ["A-1-2", "A-1-3"])).body.error.unavailable, [
    "A-1-2",
  ]);
  assert.equal((await call(b, "/me")).body.activeHold, null);
  const join = (u) =>
    call(u, "/events/1/waitlist", "POST", { section: "A", count: 2 });
  assert.equal((await join(b)).body.position, 1);
  assert.equal((await join(b)).status, 409);
  const next = await join(c);
  assert.equal(next.body.position, 2);
  assert.equal((await cancel(a, r.body.holdId)).status, 204);
  for (let i = 0; i < 50 && !(await call(b, "/me")).body.activeHold; i++)
    await delay(50);
  const offer = (await call(b, "/me")).body.activeHold;
  assert.ok(offer.fromWaitlist);
  assert.deepEqual(offer.seatIds, ["A-1-1", "A-1-2"]);
  assert.equal((await call(c, "/me")).body.waitlist[0].position, 1);
  await call(c, "/waitlist/" + next.body.entryId, "DELETE");
  await cancel(b, offer.holdId);
});

test("Validation, failed replay, 24-hour key reuse and six-seat boundary", async () => {
  const u = name("invalid");
  for (const ids of [
    [],
    ["Z-1-1"],
    ["A-1-1", "A-1-1"],
    Array.from({ length: 7 }, (_, i) => "D-3-" + (i + 1)),
  ])
    assert.equal((await hold(u, ids)).status, 400);
  const seller = name("seller");
  const a = await hold(seller, ["D-5-5"]);
  const first = await hold(u, ["D-5-5"], "k");
  assert.equal(first.status, 409);
  await cancel(seller, a.body.holdId);
  const replay = await hold(u, ["D-5-5"], "k");
  assert.equal(replay.status, 409);
  assert.deepEqual(first.body, replay.body);
  await pool.query(
    "UPDATE replays SET valid_until=clock_timestamp()-interval '1 second' WHERE user_id=$1",
    [u],
  );
  const r = await hold(
    u,
    Array.from({ length: 6 }, (_, i) => "D-3-" + (i + 1)),
    "k",
  );
  assert.equal(r.status, 201);
  const {
    rows: [data],
  } = await pool.query(
    "SELECT expires_at-created_at=interval '10 minutes' AS duration FROM holds WHERE id=$1",
    [r.body.holdId],
  );
  assert.ok(data.duration);
  await cancel(u, r.body.holdId);
});
