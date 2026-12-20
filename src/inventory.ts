import { PoolClient } from "pg";
import { lockEvent, transaction } from "./db";

type Db = PoolClient;
export type Result = { status: number; body?: any; retry?: number };
export function error(
  status: number,
  code: string,
  message: string,
  extra = {},
): Result {
  return { status, body: { error: { code, message, ...extra } } };
}
export function invalid() {
  return error(400, "INVALID_REQUEST", "Check the request fields.");
}

async function reserve(
  db: Db,
  user: string,
  ids: string[],
  entry: number | null = null,
  afterWrite?: () => void,
) {
  const {
    rows: [hold],
  } = await db.query(
    `WITH t AS (SELECT clock_timestamp() AS ts)
 INSERT INTO holds(user_id,seat_ids,created_at,expires_at,entry_id)
 SELECT $1,$2,ts,ts+interval '10 minutes',$3 FROM t
 RETURNING id AS "holdId",seat_ids AS "seatIds",status,expires_at AS "expiresAt"`,
    [user, ids, entry],
  );
  afterWrite?.();
  const updated = await db.query(
    "UPDATE seats SET hold_id=$1 WHERE id=ANY($2) AND hold_id IS NULL",
    [hold.holdId, ids],
  );
  if (updated.rowCount !== ids.length)
    throw Error("Seat ownership changed inside the event lock");
  return hold;
}

async function release(db: Db, id: string, status: "expired" | "cancelled") {
  await db.query("UPDATE holds SET status=$2 WHERE id=$1", [id, status]);
  await db.query(
    `WITH freed AS (UPDATE seats SET hold_id=NULL WHERE hold_id=$1 RETURNING section)
 INSERT INTO releases(section,hold_id) SELECT DISTINCT section,$1 FROM freed ORDER BY section`,
    [id],
  );
}

type Seat = { id: string; row_no: number; number: number };
function choose(seats: Seat[], count: number) {
  for (let i = 0; i + count <= seats.length; i++) {
    const a = seats[i],
      b = seats[i + count - 1];
    if (a.row_no === b.row_no && b.number - a.number === count - 1)
      return seats.slice(i, i + count);
  }
  return seats.slice(0, count);
}

// A released section triggers one first-fit offer. The job and all effects
// commit together. An interrupted attempt leaves the job available for retry.
async function offer(db: Db, section: string, afterWrite?: () => void) {
  const { rows: free } = await db.query<Seat>(
    "SELECT id,row_no,number FROM seats WHERE section=$1 AND hold_id IS NULL ORDER BY row_no,number",
    [section],
  );
  const {
    rows: [entry],
  } = await db.query(
    `SELECT * FROM waitlist w WHERE status='waiting' AND section=$1 AND count<=$2
 AND NOT EXISTS(SELECT 1 FROM holds h WHERE h.user_id=w.user_id AND status='active')
 ORDER BY id LIMIT 1`,
    [section, free.length],
  );
  if (!entry) return;
  const ids = choose(free, entry.count).map((s) => s.id);
  await reserve(db, entry.user_id, ids, entry.id, afterWrite);
  await db.query("UPDATE waitlist SET status='offered' WHERE id=$1", [
    entry.id,
  ]);
}

// Always called under lockEvent. Also run before direct sales to prevent
// a buyer from jumping the queue between cancellation and a worker tick.
export async function drain(db: Db, afterWrite?: () => void) {
  const due = await db.query(
    "SELECT id FROM holds WHERE status='active' AND expires_at<=statement_timestamp() ORDER BY expires_at,id",
  );
  for (const h of due.rows) await release(db, h.id, "expired");
  const jobs = await db.query("SELECT id,section FROM releases ORDER BY id");
  for (const job of jobs.rows) {
    await offer(db, job.section, afterWrite);
    await db.query("DELETE FROM releases WHERE id=$1", [job.id]);
  }
}

export function tick(afterWrite?: () => void) {
  return transaction(async (db) => {
    await lockEvent(db);
    await drain(db, afterWrite);
  });
}

export async function createHold(
  db: Db,
  user: string,
  ids: unknown,
): Promise<Result> {
  if (
    !Array.isArray(ids) ||
    ids.length < 1 ||
    ids.length > 6 ||
    new Set(ids).size !== ids.length ||
    ids.some(
      (x) => typeof x !== "string" || !/^[A-E]-(10|[1-9])-(10|[1-9])$/.test(x),
    )
  )
    return invalid();
  await drain(db);
  const seats = await db.query(
    "SELECT id,hold_id FROM seats WHERE id=ANY($1)",
    [ids],
  );
  if (seats.rowCount !== ids.length) return invalid();
  if (
    (
      await db.query(
        "SELECT 1 FROM holds WHERE user_id=$1 AND status='active'",
        [user],
      )
    ).rowCount
  )
    return error(409, "ACTIVE_HOLD_EXISTS", "You already hold seats.");
  const unavailable = seats.rows
    .filter((s) => s.hold_id)
    .map((s) => s.id)
    .sort();
  if (unavailable.length)
    return error(
      409,
      "SEAT_UNAVAILABLE",
      "Seats " + unavailable.join(", ") + " are not free.",
      { unavailable },
    );
  return { status: 201, body: await reserve(db, user, ids) };
}

export async function resolveHold(
  db: Db,
  user: string,
  id: string,
  confirm: boolean,
): Promise<Result> {
  const {
    rows: [h],
  } = await db.query(
    `SELECT *,expires_at<=clock_timestamp() AS due FROM holds
 WHERE id::text=$1 AND user_id=$2`,
    [id, user],
  );
  if (!h) return error(404, "HOLD_NOT_FOUND", "Hold not found.");
  if (h.status === "active" && h.due) {
    await release(db, id, "expired");
    h.status = "expired";
  }
  if (confirm && h.status === "expired")
    return error(409, "HOLD_EXPIRED", "The hold has expired.");
  if (h.status !== "active")
    return error(409, "HOLD_NOT_ACTIVE", "The hold is no longer active.");
  if (!confirm) {
    await release(db, id, "cancelled");
    return { status: 204 };
  }
  await db.query("UPDATE holds SET status='confirmed' WHERE id=$1", [id]);
  const {
    rows: [booking],
  } = await db.query("INSERT INTO bookings(hold_id) VALUES ($1) RETURNING id", [
    id,
  ]);
  const booked = await db.query(
    "INSERT INTO booked_seats(seat_id,booking_id) SELECT id,$2 FROM seats WHERE hold_id=$1",
    [id, booking.id],
  );
  if (booked.rowCount !== h.seat_ids.length)
    throw Error("Booking does not match hold");
  return { status: 200, body: { bookingId: booking.id, seatIds: h.seat_ids } };
}

export async function join(
  db: Db,
  user: string,
  section: unknown,
  count: unknown,
): Promise<Result> {
  if (
    typeof section !== "string" ||
    !/^[A-E]$/.test(section) ||
    typeof count !== "number" ||
    !Number.isInteger(count) ||
    count < 1 ||
    count > 6
  )
    return invalid();
  await drain(db);
  const {
    rows: [entry],
  } = await db.query(
    `INSERT INTO waitlist(user_id,section,count) VALUES($1,$2,$3)
 ON CONFLICT DO NOTHING RETURNING id AS "entryId",section,count,status`,
    [user, section, count],
  );
  if (!entry)
    return error(
      409,
      "ALREADY_ON_WAITLIST",
      "You are already waiting in that section.",
    );
  const {
    rows: [{ position }],
  } = await db.query(
    "SELECT count(*)::int AS position FROM waitlist WHERE section=$1 AND status='waiting'",
    [section],
  );
  return { status: 201, body: { ...entry, position } };
}
