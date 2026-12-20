import { pool } from "./db";
import { tick } from "./inventory";
import { setTimeout as sleep } from "node:timers/promises";

async function run() {
  let cleanup = 0;
  for (;;) {
    try {
      if (
        (
          await pool.query(`SELECT 1 WHERE EXISTS(SELECT FROM releases)
     OR EXISTS(SELECT FROM holds WHERE status='active' AND expires_at<=statement_timestamp())`)
        ).rowCount
      )
        await tick();
      if (++cleanup % 600 === 0)
        await pool.query(
          "DELETE FROM replays WHERE valid_until<=statement_timestamp()",
        );
    } catch (e) {
      console.error("Worker transaction failed. Retrying.", e);
      await sleep(500);
    }
    await sleep(100);
  }
}
void run();
