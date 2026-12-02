-- Plan's kanban columns (src/commitments/lanes.ts): where the owner put a card by hand. The Postgres twin is
-- sql/054, which says what each column means.
--
-- Times are ISO-8601 text written by the app.

create table if not exists card_lane (
  commitment_id  integer primary key,
  lane           text not null,
  waiting_on     text,
  follow_up_at   text,
  need           text,
  set_by         text not null,
  set_at         text not null,
  foreign key (commitment_id) references commitment(id) on delete cascade
);
