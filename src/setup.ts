import { readFileSync, readdirSync } from "node:fs";
import { lockEvent, pool, transaction } from "./db";

transaction(async (db) => {
  await lockEvent(db);
  await db.query(
    "CREATE TABLE IF NOT EXISTS migrations(name text PRIMARY KEY)",
  );
  for (const file of readdirSync("migrations")
    .filter((x) => x.endsWith(".sql"))
    .sort()) {
    if (
      (await db.query("SELECT 1 FROM migrations WHERE name=$1", [file]))
        .rowCount
    )
      continue;
    await db.query(readFileSync("migrations/" + file, "utf8"));
    await db.query("INSERT INTO migrations VALUES ($1)", [file]);
  }
  await db.query(readFileSync("seed.sql", "utf8"));
  console.log("Summer Concert ready");
})
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => pool.end());
