"use client";
import { useEffect, useState, useRef } from "react";

type Seat = {
  seatId: string;
  section: string;
  row: number;
  number: number;
  status: "free" | "mine" | "held" | "booked";
};
type Me = {
  serverNow: string;
  activeHold: null | {
    holdId: string;
    seatIds: string[];
    expiresAt: string;
    fromWaitlist: boolean;
  };
  waitlist: {
    entryId: number;
    section: string;
    count: number;
    position: number;
  }[];
  bookings: { bookingId: string; seatIds: string[] }[];
};
type EventInfo = {
  name: string;
  startsAt: string;
  timezone: string;
  sections: string[];
};
type Failure = { code: string; retry?: string; unavailable?: string[] };
const messages: Record<string, [string, string]> = {
  INVALID_REQUEST: [
    "Check your name and seat selection.",
    "تحقق من الاسم والمقاعد المحددة.",
  ],
  SEAT_UNAVAILABLE: [
    "These seats are no longer free",
    "لم تعد هذه المقاعد متاحة",
  ],
  ACTIVE_HOLD_EXISTS: [
    "Confirm or cancel your existing hold first.",
    "أكّد حجزك المؤقت أو ألغِه أولاً.",
  ],
  IDEMPOTENCY_KEY_REUSED: [
    "This request key has already been used. Try again.",
    "استُخدم مفتاح الطلب سابقًا. حاول مجددًا.",
  ],
  RATE_LIMITED: [
    "Too many requests. Retry in",
    "طلبات كثيرة. أعد المحاولة بعد",
  ],
  HOLD_NOT_FOUND: [
    "No hold found under this name.",
    "لم نجد حجزًا مؤقتًا بهذا الاسم.",
  ],
  HOLD_EXPIRED: [
    "Your hold has expired. Select seats again.",
    "انتهت مهلة الحجز. اختر مقاعدك مجددًا.",
  ],
  HOLD_NOT_ACTIVE: [
    "This hold is no longer active.",
    "هذا الحجز المؤقت لم يعد نشطًا.",
  ],
  ALREADY_ON_WAITLIST: [
    "You are already waiting in this section.",
    "أنت في قائمة انتظار هذا القسم بالفعل.",
  ],
  EVENT_NOT_FOUND: ["Event not found.", "لم نعثر على الفعالية."],
  SERVICE_UNAVAILABLE: [
    "Connection lost. Retrying…",
    "انقطع الاتصال. جارٍ إعادة المحاولة…",
  ],
};
const api = "http://localhost:8080";
export default function Page() {
  const [ar, language] = useState(false),
    [name, setName] = useState("");
  useEffect(() => {
    setName(localStorage.getItem("name") || "");
    language(localStorage.getItem("lang") === "ar");
  }, []);
  useEffect(() => {
    document.documentElement.dir = ar ? "rtl" : "ltr";
    document.documentElement.lang = ar ? "ar" : "en";
  }, [ar]);
  const t = (en: string, arabic: string) => (ar ? arabic : en);
  return (
    <main>
      <header>
        <strong>
          <span>♪</span> {t("Amman Live", "عمّان لايف")}
        </strong>
        <button
          className="lang"
          onClick={() => {
            localStorage.setItem("lang", ar ? "en" : "ar");
            language(!ar);
          }}
        >
          {ar ? "English" : "العربية"}
        </button>
      </header>
      <label className="identity">
        {t("Your name", "اسمك")}
        <input
          dir="auto"
          placeholder={t("Enter your name", "أدخل اسمك")}
          maxLength={50}
          value={name}
          onChange={(e) => {
            setName(e.target.value);
            localStorage.setItem("name", e.target.value);
          }}
        />
      </label>
      <Venue key={name.trim()} user={name.trim()} ar={ar} />
    </main>
  );
}
function Venue({ user, ar }: { user: string; ar: boolean }) {
  const t = (en: string, arabic: string) => (ar ? arabic : en);
  const [event, setEvent] = useState<EventInfo>(),
    [me, setMe] = useState<Me>(),
    [seats, setSeats] = useState<Seat[]>([]);
  const [section, change] = useState("A"),
    [chosen, select] = useState<string[]>([]),
    [count, setCount] = useState(1);
  const [now, setNow] = useState(0),
    [busy, setBusy] = useState(false),
    [failure, setFailure] = useState<Failure>(),
    [offline, setOffline] = useState(false);
  const sequence = useRef(0),
    clock = useRef(0);
  async function request(
    path: string,
    method = "GET",
    body?: unknown,
    key?: string,
  ) {
    const res = await fetch(api + path, {
      method,
      signal: AbortSignal.timeout(6000),
      headers: {
        "X-User-Id": encodeURIComponent(user || "concert-preview"),
        "X-Name-Encoding": "percent",
        ...(body ? { "Content-Type": "application/json" } : {}),
        ...(key ? { "Idempotency-Key": key } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = res.status === 204 ? null : await res.json();
    if (!res.ok) throw { ...data.error, retry: res.headers.get("Retry-After") };
    return data;
  }
  async function refresh() {
    const n = ++sequence.current;
    try {
      const [map, info, profile] = await Promise.all([
        request("/events/1/seats"),
        request("/events/1"),
        user ? request("/me") : null,
      ]);
      if (sequence.current !== n) return;
      setEvent(info);
      setSeats(map);
      setMe(profile);
      setOffline(false);
      if (profile) {
        clock.current = Date.parse(profile.serverNow) - Date.now();
        setNow(Date.now() + clock.current);
      }
      select((prev) =>
        prev.filter((id) =>
          map.some((s: Seat) => s.seatId === id && s.status === "free"),
        ),
      );
    } catch {
      if (sequence.current === n) setOffline(true);
    }
  }
  useEffect(() => {
    let stopped = false,
      timer: ReturnType<typeof setTimeout>;
    async function poll() {
      await refresh();
      if (!stopped) timer = setTimeout(poll, 900);
    }
    void poll();
    const tick = setInterval(() => setNow(Date.now() + clock.current), 250);
    return () => {
      stopped = true;
      sequence.current++;
      clearTimeout(timer);
      clearInterval(tick);
    };
  }, [user]);
  async function act(
    path: string,
    method = "POST",
    data?: unknown,
    key = false,
  ) {
    if (busy || !user) return;
    setBusy(true);
    setFailure(undefined);
    try {
      await request(path, method, data, key ? crypto.randomUUID() : undefined);
      select([]);
    } catch (e) {
      setFailure(
        (e as Failure)?.code && messages[(e as Failure).code]
          ? (e as Failure)
          : { code: "SERVICE_UNAVAILABLE" },
      );
    } finally {
      await refresh();
      setBusy(false);
    }
  }
  const held = me?.activeHold;
  const left = held
    ? Math.max(0, Math.ceil((Date.parse(held.expiresAt) - now) / 1000))
    : 0;
  const err = offline ? { code: "SERVICE_UNAVAILABLE" } : failure;
  const labels = {
    free: t("Free", "متاح"),
    held: t("Held", "مؤقت"),
    booked: t("Booked", "محجوز"),
    mine: t("My hold", "حجزي المؤقت"),
    selected: t("Selected", "محدد"),
  };
  const visible = seats.filter((s) => s.section === section);
  function format(zone?: string) {
    return (
      event &&
      new Intl.DateTimeFormat(ar ? "ar-JO" : "en-GB", {
        ...(!zone
          ? { weekday: "short", day: "numeric", month: "long", year: "numeric" }
          : {}),
        timeZone: zone,
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
      }).format(new Date(event.startsAt))
    );
  }
  return (
    <>
      <section className="hero">
        <div>
          <small>{t("LIVE MUSIC  /  AMMAN", "موسيقى حيّة  /  عمّان")}</small>
          <h1>{t(event?.name || "Summer Concert", "حفلة الصيف")}</h1>
          <div>
            {event && (
              <>
                {format()}{" "}
                <bdi dir="ltr">
                  ({event.timezone} {format(event.timezone)})
                </bdi>
              </>
            )}
          </div>
        </div>
        <div className="sun" aria-hidden="true" />
      </section>
      {err && (
        <p role="alert">
          {messages[err.code]?.[ar ? 1 : 0]}{" "}
          {err.retry && (
            <>
              {err.retry} {t("seconds", "ثانية")}
            </>
          )}{" "}
          <bdi dir="ltr">{err.unavailable?.join(", ")}</bdi>
        </p>
      )}
      <div className="columns">
        <section className="map">
          <div className="line">
            <h2>{t("Choose a section", "اختر القسم")}</h2>
            <small>
              {visible.filter((s) => s.status === "free").length}{" "}
              {t("available", "متاح")}
            </small>
          </div>
          <nav>
            {(event?.sections || ["A", "B", "C", "D", "E"]).map((s) => (
              <button
                key={s}
                aria-pressed={section === s}
                onClick={() => change(s)}
              >
                {s}
              </button>
            ))}
          </nav>
          <div className="stage">{t("STAGE", "المسرح")}</div>
          <div className="grid" dir="ltr">
            {Array.from({ length: 10 }, (_, i) => (
              <div className="row" key={i}>
                <small>{i + 1}</small>
                {visible
                  .filter((s) => s.row === i + 1)
                  .map((s) => {
                    const on = chosen.includes(s.seatId);
                    return (
                      <button
                        key={s.seatId}
                        aria-label={s.seatId + " " + labels[s.status]}
                        title={s.seatId}
                        className={on ? "selected" : s.status}
                        aria-pressed={on}
                        disabled={
                          !!held ||
                          !user ||
                          busy ||
                          s.status !== "free" ||
                          (!on && chosen.length >= 6)
                        }
                        onClick={() =>
                          select(
                            on
                              ? chosen.filter((id) => id !== s.seatId)
                              : [...chosen, s.seatId],
                          )
                        }
                      >
                        {s.number}
                      </button>
                    );
                  })}
              </div>
            ))}
          </div>
          <div className="legend">
            {Object.entries(labels).map(([k, v]) => (
              <span key={k}>
                <i className={k} />
                {v}
              </span>
            ))}
          </div>
        </section>
        <aside>
          <section>
            {held ? (
              <>
                <h2 role="status">
                  {held.fromWaitlist
                    ? t("Waitlist offer ready!", "وصل عرض من قائمة الانتظار!")
                    : t("Your hold", "حجزك المؤقت")}
                </h2>
                <bdi dir="ltr">{held.seatIds.join(" · ")}</bdi>
                <time dir="ltr">
                  {Math.floor(left / 60)}:{String(left % 60).padStart(2, "0")}
                </time>
                <button
                  className="primary"
                  disabled={busy || !left}
                  onClick={() =>
                    act(
                      "/holds/" + held.holdId + "/confirm",
                      "POST",
                      undefined,
                      true,
                    )
                  }
                >
                  {t("Confirm", "تأكيد")}
                </button>
                <button
                  className="wide"
                  disabled={busy}
                  onClick={() => act("/holds/" + held.holdId, "DELETE")}
                >
                  {t("Cancel", "إلغاء")}
                </button>
              </>
            ) : (
              <>
                <div className="line">
                  <h2>{t("Your seats", "مقاعدك")}</h2>
                  <bdi dir="ltr">{chosen.length} / 6</bdi>
                </div>
                <p>
                  {!user ? (
                    t(
                      "Enter your name above to select seats.",
                      "أدخل اسمك في الأعلى لاختيار المقاعد.",
                    )
                  ) : chosen.length ? (
                    <bdi dir="ltr">{chosen.join(" · ")}</bdi>
                  ) : (
                    t(
                      "Choose up to six seats on the map.",
                      "اختر حتى ستة مقاعد من الخريطة.",
                    )
                  )}
                </p>
                <button
                  className="primary"
                  disabled={busy || !user || !chosen.length}
                  onClick={() =>
                    act("/events/1/holds", "POST", { seatIds: chosen }, true)
                  }
                >
                  {t("Hold for 10 minutes", "احجز مؤقتًا لمدة ١٠ دقائق")}
                </button>
              </>
            )}
          </section>
          <section>
            <h2>{t("Waitlist", "قائمة الانتظار")}</h2>
            <label className="line">
              {t("Seats in section", "عدد المقاعد في القسم")} {section}
              <select value={count} onChange={(e) => setCount(+e.target.value)}>
                {[1, 2, 3, 4, 5, 6].map((n) => (
                  <option key={n}>{n}</option>
                ))}
              </select>
            </label>
            <button
              className="wide"
              disabled={
                !user || busy || me?.waitlist.some((w) => w.section === section)
              }
              onClick={() =>
                act("/events/1/waitlist", "POST", { section, count })
              }
            >
              {t("Join waitlist", "انضم لقائمة الانتظار")}
            </button>
            {me?.waitlist.map((w) => (
              <p className="line" key={w.entryId}>
                <bdi dir="ltr">
                  {w.section} × {w.count}
                </bdi>{" "}
                {t("Position", "الدور")} {w.position}{" "}
                <button
                  disabled={busy}
                  onClick={() => act("/waitlist/" + w.entryId, "DELETE")}
                >
                  {t("Leave", "مغادرة")}
                </button>
              </p>
            ))}
          </section>
          <section>
            <h2>{t("Confirmed seats", "المقاعد المؤكدة")}</h2>
            {me?.bookings.length ? (
              me.bookings.map((b) => (
                <p key={b.bookingId}>
                  <bdi dir="ltr">✓ {b.seatIds.join(" · ")}</bdi>
                </p>
              ))
            ) : (
              <p>{t("No bookings yet.", "لا توجد حجوزات بعد.")}</p>
            )}
          </section>
        </aside>
      </div>
    </>
  );
}
