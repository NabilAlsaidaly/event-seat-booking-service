import Redis from "ioredis";
import { randomUUID } from "node:crypto";
import type { Request } from "express";
import { PoolClient } from "pg";
import { lockEvent, transaction } from "./db";
import { error, invalid, Result } from "./inventory";

export const redis = new Redis(
  process.env.REDIS_URL || "redis://127.0.0.1:6379",
  { maxRetriesPerRequest: 1, commandTimeout: 2000 },
);
// Atomic rolling window. Members use distinct IDs even at the same timestamp.
const limit = `
local t=redis.call('TIME')
local now=t[1]*1000000+t[2]
redis.call('ZREMRANGEBYSCORE',KEYS[1],'-inf',now-60000000)
if redis.call('ZCARD',KEYS[1])>=10 then
 local first=redis.call('ZRANGE',KEYS[1],0,0,'WITHSCORES')
 return math.max(1,math.ceil((first[2]+60000000-now)/1000000))
end
redis.call('ZADD',KEYS[1],now,ARGV[1])
redis.call('EXPIRE',KEYS[1],60)
return 0`;

function canonical(value: any): string {
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (value && typeof value === "object")
    return (
      "{" +
      Object.keys(value)
        .sort()
        .map((k) => JSON.stringify(k) + ":" + canonical(value[k]))
        .join(",") +
      "}"
    );
  return JSON.stringify(value);
}

export async function write(
  req: Request,
  kind: "hold" | "confirm" | "other",
  work: (db: PoolClient, user: string) => Promise<Result>,
): Promise<Result> {
  const user = req.get("X-User-Id")!;
  const key = kind === "other" ? undefined : req.get("Idempotency-Key");
  if (key !== undefined && (!key.trim() || Buffer.byteLength(key) > 512))
    return invalid();
  const fingerprint = canonical([req.method, req.path, req.body ?? null]);
  return transaction(async (db) => {
    await lockEvent(db);
    if (key) {
      const {
        rows: [saved],
      } = await db.query(
        "SELECT * FROM replays WHERE user_id=$1 AND key=$2 AND valid_until>clock_timestamp()",
        [user, key],
      );
      if (saved)
        return saved.fingerprint === fingerprint
          ? saved.result
          : error(
              422,
              "IDEMPOTENCY_KEY_REUSED",
              "This key was used with a different request.",
            );
    }
    let result: Result;
    const retry =
      kind === "hold"
        ? Number(await redis.eval(limit, 1, "rate:" + user, randomUUID()))
        : 0;
    if (retry)
      result = {
        ...error(429, "RATE_LIMITED", "Too many requests. Please retry later."),
        retry,
      };
    else result = await work(db, user);
    if (key)
      await db.query(
        `INSERT INTO replays VALUES($1,$2,$3,$4,clock_timestamp()+interval '24 hours')
   ON CONFLICT(user_id,key) DO UPDATE SET fingerprint=excluded.fingerprint,result=excluded.result,valid_until=excluded.valid_until`,
        [user, key, fingerprint, result],
      );
    return result;
  });
}
