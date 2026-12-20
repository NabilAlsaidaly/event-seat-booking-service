CREATE TABLE events (
 id integer PRIMARY KEY CHECK(id=1), name text NOT NULL,
 starts_at timestamptz NOT NULL, timezone text NOT NULL
);
CREATE TABLE waitlist (
 id serial PRIMARY KEY, user_id varchar(50) NOT NULL,
 section text NOT NULL CHECK(section IN ('A','B','C','D','E')),
 count int NOT NULL CHECK(count BETWEEN 1 AND 6),
 status text NOT NULL DEFAULT 'waiting' CHECK(status IN ('waiting','offered','cancelled'))
);
CREATE UNIQUE INDEX waiting_once ON waitlist(user_id,section) WHERE status='waiting';
CREATE INDEX fifo ON waitlist(section,id) WHERE status='waiting';
CREATE TABLE holds (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id varchar(50) NOT NULL,
 seat_ids text[] NOT NULL CHECK (cardinality(seat_ids) BETWEEN 1 AND 6),
 status text NOT NULL DEFAULT 'active' CHECK(status IN ('active','expired','cancelled','confirmed')),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(), expires_at timestamptz NOT NULL,
 entry_id int UNIQUE REFERENCES waitlist(id),
 CHECK (expires_at = created_at + interval '10 minutes')
);
CREATE UNIQUE INDEX active_once ON holds(user_id) WHERE status='active';
CREATE INDEX due ON holds(expires_at) WHERE status='active';
CREATE TABLE seats (
 id text PRIMARY KEY, section text NOT NULL, row_no int NOT NULL, number int NOT NULL,
 hold_id uuid REFERENCES holds(id), UNIQUE(section,row_no,number)
);
CREATE INDEX held_by ON seats(hold_id);
CREATE TABLE bookings (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), hold_id uuid NOT NULL UNIQUE REFERENCES holds(id)
);
CREATE TABLE booked_seats (
 seat_id text PRIMARY KEY REFERENCES seats(id), booking_id uuid NOT NULL REFERENCES bookings(id)
);
CREATE TABLE releases (
 id serial PRIMARY KEY, section text NOT NULL, hold_id uuid NOT NULL REFERENCES holds(id),
 UNIQUE (hold_id,section)
);
CREATE TABLE replays (
 user_id varchar(50) NOT NULL, key text NOT NULL, fingerprint text NOT NULL,
 result jsonb NOT NULL, valid_until timestamptz NOT NULL,
 PRIMARY KEY(user_id,key)
);
CREATE INDEX replay_expiry ON replays(valid_until);
