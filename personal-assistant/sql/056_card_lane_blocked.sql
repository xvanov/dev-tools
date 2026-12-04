-- Plan's kanban (src/commitments/lanes.ts, PLAN.md D43): one Backlog column instead of Inbox + Next, and a
-- Blocked column for a card that waits on other cards. The SQLite twin is sql-sqlite/028.
--
--   card_lane.blocked_by  the card ids a card in Blocked waits on, comma-separated ("12,15"). Kept on the
--                         Backlog row the system writes when every one of them is done or dismissed
--                         (set_by 'jarvis'), so the card can say what unblocked it.
--   card_lane.lane        now inbox | doing | blocked | on_me | waiting. A card put in Next by hand is in
--                         Backlog (the key stays `inbox`); the code reads a leftover 'next' row the same way.

alter table card_lane add column if not exists blocked_by text;
update card_lane set lane = 'inbox' where lane = 'next';
