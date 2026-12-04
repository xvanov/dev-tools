-- Plan's kanban (src/commitments/lanes.ts, PLAN.md D43): one Backlog column instead of Inbox + Next, and a
-- Blocked column for a card that waits on other cards. The Postgres twin is sql/056, which says what the
-- column holds.

alter table card_lane add column blocked_by text;
update card_lane set lane = 'inbox' where lane = 'next';
