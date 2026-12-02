-- Run sessions on Build (src/build/runSessions.ts): agent sessions opened in termhub by hand (not by
-- Build), observed only, and which open Plan card each one works on. The SQLite twin is sql-sqlite/024.
--
--   run_session_match  one row per termhub session (machine: the PA_MACHINES name, or this machine's
--                      hostname; session_id: termhub's id). What was last seen of it (harness, title,
--                      cwd, last transcript line). The automatic verdict: auto_card_id (null = not in
--                      the plan), auto_verdict planned | unplanned | unknown, auto_source rule | model,
--                      confidence, one-line reason, the model, and auto_hash, the hash of what was judged
--                      (no new model call until it changes). The owner's correction: manual card |
--                      unplanned (null = none) and manual_card_id; a correction always wins over the
--                      automatic verdict until it is cleared.
--
-- Times are ISO-8601 text written by the app.

create table if not exists run_session_match (
  machine         text not null,
  session_id      text not null,
  harness         text,
  title           text,
  cwd             text,
  agent_session   text,
  last_at         text,
  auto_card_id    bigint,
  auto_verdict    text,
  auto_source     text,
  auto_confidence double precision,
  auto_reason     text,
  auto_model      text,
  auto_hash       text,
  auto_at         text,
  manual          text,
  manual_card_id  bigint,
  manual_at       text,
  first_seen_at   text not null,
  last_seen_at    text not null,
  primary key (machine, session_id)
);
create index if not exists run_session_match_seen_idx on run_session_match (last_seen_at);
