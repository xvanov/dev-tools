-- Plan's kanban columns (src/commitments/lanes.ts): where the owner put a card by hand. The SQLite twin is
-- sql-sqlite/026.
--
--   card_lane  one row per card the owner (or the chat, or `pa card move`) placed in a column:
--              lane          inbox | next | doing | on_me | waiting (Done is the card's status, not a row)
--              waiting_on    who or what it waits on (another person or organisation), for waiting
--              follow_up_at  when to chase them (optional), for waiting
--              need          what is needed from the owner (optional), for on_me
--              set_by        who placed it (you, chat)
--              set_at        when
--
-- No row: the card's column is worked out from what the system knows (a live Build run, a question for
-- you, a blocker, the due date). A row wins over that until something newer happens to the card (a run
-- starts, asks or ends; a question or "looks done" arrives; a blocker is judged): lanes.place.
-- Each move is also a same-status ledger_transition row (before.edit.lane), like a card edit.
--
-- Times are ISO-8601 text written by the app.

create table if not exists card_lane (
  commitment_id  bigint primary key references commitment(id) on delete cascade,
  lane           text not null,
  waiting_on     text,
  follow_up_at   text,
  need           text,
  set_by         text not null,
  set_at         text not null
);
