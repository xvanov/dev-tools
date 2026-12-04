-- The critical path on Plan (src/commitments/schedule.ts, PLAN.md D45): estimate and `after` on the card, a
-- deadline and hoursPerDay on the project. The Postgres twin is sql/057, which says what each column holds.

alter table commitment add column estimate text;
alter table commitment add column after_cards text;
alter table project add column cpm_deadline text;
alter table project add column cpm_hours_per_day real;
