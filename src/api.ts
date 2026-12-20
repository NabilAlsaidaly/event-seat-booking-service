import "reflect-metadata";
import {
  Controller,
  Module,
  Get,
  Post,
  Delete,
  Req,
  Res,
  Param,
  ArgumentsHost,
  HttpException,
} from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import type { Request, Response, NextFunction } from "express";
import { pool } from "./db";
import { createHold, error, join, resolveHold, Result } from "./inventory";
import { redis, write } from "./requests";

function send(res: Response, result: Result) {
  if (result.retry) res.set("Retry-After", String(result.retry));
  if (result.status === 204) return res.status(204).end();
  return res.status(result.status).json(result.body);
}
const missing = error(404, "EVENT_NOT_FOUND", "Event not found.");

@Controller()
class Concert {
  @Get("health")
  async health(@Res() res: Response) {
    const [db, cache] = await Promise.allSettled([
      pool.query("SELECT 1"),
      redis.ping(),
    ]);
    const database = db.status === "fulfilled",
      connected = cache.status === "fulfilled";
    return res
      .status(database && connected ? 200 : 503)
      .json({ database, redis: connected });
  }
  @Get("events/:event")
  async event(@Param("event") id: string, @Res() res: Response) {
    if (id !== "1") return send(res, missing);
    const {
      rows: [event],
    } = await pool.query(
      'SELECT id,name,starts_at AS "startsAt",timezone FROM events WHERE id=1',
    );
    return res.json({ ...event, sections: ["A", "B", "C", "D", "E"] });
  }
  @Get("events/:event/seats")
  async seats(
    @Param("event") id: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    if (id !== "1") return send(res, missing);
    const { rows } = await pool.query(
      `SELECT s.id AS "seatId",section,row_no AS "row",number,
   CASE WHEN h.status='confirmed' THEN 'booked'
   WHEN h.id IS NULL OR h.expires_at<=statement_timestamp() THEN 'free'
   WHEN h.user_id=$1 THEN 'mine' ELSE 'held' END AS status
   FROM seats s LEFT JOIN holds h ON h.id=s.hold_id ORDER BY section,row_no,number`,
      [req.get("X-User-Id")],
    );
    return res.json(rows);
  }
  @Post("events/:event/holds")
  async hold(
    @Param("event") id: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    return send(
      res,
      await write(req, "hold", async (db, u) =>
        id === "1" ? createHold(db, u, req.body?.seatIds) : missing,
      ),
    );
  }
  @Post("holds/:id/confirm")
  async confirm(
    @Param("id") id: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    return send(
      res,
      await write(req, "confirm", (db, u) => resolveHold(db, u, id, true)),
    );
  }
  @Delete("holds/:id")
  async cancel(
    @Param("id") id: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    return send(
      res,
      await write(req, "other", (db, u) => resolveHold(db, u, id, false)),
    );
  }
  @Post("events/:event/waitlist")
  async wait(
    @Param("event") id: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    return send(
      res,
      await write(req, "other", async (db, u) =>
        id === "1" ? join(db, u, req.body?.section, req.body?.count) : missing,
      ),
    );
  }
  @Delete("waitlist/:id")
  async leave(
    @Param("id") id: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    return send(
      res,
      await write(req, "other", async (db, u) => {
        await db.query(
          "UPDATE waitlist SET status='cancelled' WHERE id::text=$1 AND user_id=$2 AND status='waiting'",
          [id, u],
        );
        return { status: 204 };
      }),
    );
  }
  @Get("me")
  async me(@Req() req: Request) {
    const {
      rows: [view],
    } = await pool.query(
      `WITH queue AS (
    SELECT *,row_number() OVER(PARTITION BY section ORDER BY id) AS position
    FROM waitlist WHERE status='waiting')
    SELECT statement_timestamp() AS "serverNow",
    (SELECT json_build_object('holdId',id,'seatIds',seat_ids,'expiresAt',expires_at,'fromWaitlist',entry_id IS NOT NULL)
     FROM holds WHERE user_id=$1 AND status='active' AND expires_at>statement_timestamp()) AS "activeHold",
    COALESCE((SELECT json_agg(json_build_object('bookingId',b.id,'seatIds',h.seat_ids) ORDER BY h.created_at)
    FROM bookings b JOIN holds h ON b.hold_id=h.id WHERE user_id=$1),'[]') AS bookings,
    COALESCE((SELECT json_agg(json_build_object('entryId',id,'section',section,'count',count,'status',status,'position',position) ORDER BY id)
    FROM queue WHERE user_id=$1),'[]') AS waitlist`,
      [req.get("X-User-Id")],
    );
    return view;
  }
}
@Module({ controllers: [Concert] })
class App {}
async function main() {
  const app = await NestFactory.create(App);
  app.enableCors({
    origin: ["http://localhost:3000", "http://127.0.0.1:3000"],
    exposedHeaders: ["Retry-After", "X-Instance"],
  });
  app.use((req: Request, res: Response, next: NextFunction) => {
    res
      .set("X-Instance", process.env.INSTANCE || "local")
      .set("Cache-Control", "no-store");
    let user = req.get("X-User-Id") || "";
    // Browser headers use Latin-1. The web client marks encoded Unicode names.
    if (req.get("X-Name-Encoding") === "percent") {
      try {
        user = decodeURIComponent(user);
      } catch {
        user = "";
      }
    }
    if (
      !user.trim() ||
      Array.from(user).length > 50 ||
      /[\x00-\x1f\x7f]/.test(user)
    )
      return send(
        res,
        error(
          400,
          "INVALID_REQUEST",
          "Supply an X-User-Id of 1 to 50 characters.",
        ),
      );
    req.headers["x-user-id"] = user;
    next();
  });
  app.useGlobalFilters({
    catch(e: unknown, host: ArgumentsHost) {
      const code = e instanceof HttpException ? e.getStatus() : 500;
      if (code >= 500) console.error(e);
      send(
        host.switchToHttp().getResponse(),
        code >= 500
          ? error(503, "SERVICE_UNAVAILABLE", "Please retry.")
          : error(code, "INVALID_REQUEST", "Invalid request."),
      );
    },
  });
  await app.listen(Number(process.env.PORT || 8080), "0.0.0.0");
}
void main();
