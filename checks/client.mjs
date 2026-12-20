import { randomUUID } from "node:crypto";
import pg from "pg";
export const pool = new pg.Pool({
  connectionString:
    process.env.DATABASE_URL ||
    "postgres://postgres:concert@127.0.0.1:5432/postgres",
});
export const run = randomUUID().slice(0, 8);
export async function call(user, path, method = "GET", body, key) {
  const response = await fetch(
    (process.env.API_URL || "http://127.0.0.1:8080") + path,
    {
      method,
      headers: {
        "X-User-Id": user,
        "Content-Type": "application/json",
        ...(key ? { "Idempotency-Key": key } : {}),
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30000),
    },
  );
  return {
    status: response.status,
    body: response.status === 204 ? null : await response.json(),
    instance: response.headers.get("x-instance"),
    retry: response.headers.get("retry-after"),
  };
}
export const hold = (user, seatIds, key) =>
  call(user, "/events/1/holds", "POST", { seatIds }, key);
export const confirm = (user, id, key) =>
  call(user, "/holds/" + id + "/confirm", "POST", undefined, key);
export const cancel = (user, id) => call(user, "/holds/" + id, "DELETE");
