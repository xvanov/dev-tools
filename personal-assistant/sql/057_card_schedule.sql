-- The critical path on Plan (src/commitments/schedule.ts, PLAN.md D45): schedule data on the card itself, so
-- the board's Critical path view works for any card, not only a page's tasks. The SQLite twin is
-- sql-sqlite/029.
--
--   commitment.estimate          working hours as typed: "4", "4h", "90m", "1.5d" (a day is the schedule's
--                                hoursPerDay). null: not set (a page task's estimate applies, else 4h, flagged)
--   commitment.after_cards       JSON, the page format: [12, {"card": 15, "lag": "2h"}], finish-to-start, a
--                                negative lag is a lead. null: not set (a page task's `after` applies). The
--                                card's Blocked lane (card_lane.blocked_by) adds to it either way.
--   project.cpm_deadline         the project's deadline on the board's critical path: "2026-12-11T17:00"
--                                (local time) or an ISO time; null: none
--   project.cpm_hours_per_day    working hours in one calendar day for the project; null: 24
--
-- Written by editCard (src/commitments.ts) and schedule.setSettings, never by distillation.

alter table commitment add column if not exists estimate text;
alter table commitment add column if not exists after_cards text;
alter table project add column if not exists cpm_deadline text;
alter table project add column if not exists cpm_hours_per_day real;
