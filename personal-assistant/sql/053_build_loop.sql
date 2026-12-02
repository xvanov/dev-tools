-- The Loop (src/build/loop.ts, loopRun.ts; PLAN.md D38): a Build run is done when Jarvis's code checks say so, not
-- when the agent says so. The SQLite twin is sql-sqlite/025.
--
--   build_run.loop_id       the first attempt's run id (null on a first attempt: the run is its own loop)
--   build_run.attempt       1 for the first attempt, 2 and 3 for the fresh agents that retried it
--   build_run.prev_run_id   the attempt this one continues (same branch and worktree), or null
--   build_run.loop_gate     what closes the run: code (local tests + CI on the pushed commit) | off (claims only)
--   build_run.loop_retries  fresh attempts allowed after a failed check (0-2)
--   build_run.done_report   the agent's structured done report (JSON: kind, result, pr, branch, commit, files,
--                           tested, report, citations, no_gate_reason), or {legacy:true, result} for a bare done
--   build_run.gate_result   what Jarvis checked and found (JSON: mode, claims, tests, ci, verdict, reasons)
--   build_profile.loop_gate / loop_retries   a profile's Loop setting: a profile is a recipe (null = the default:
--                           code for a profile that can write, off for a read-only one; 2 retries)
--
-- States added to build_run.state: verifying (the agent reported done; the checks run) and blocked (the agent
-- cannot go on without the owner; waits for an answer).

alter table build_run add column if not exists loop_id bigint;
alter table build_run add column if not exists attempt integer not null default 1;
alter table build_run add column if not exists prev_run_id bigint;
alter table build_run add column if not exists loop_gate text;
alter table build_run add column if not exists loop_retries integer;
alter table build_run add column if not exists done_report text;
alter table build_run add column if not exists gate_result text;
create index if not exists build_run_loop_idx on build_run (loop_id);

alter table build_profile add column if not exists loop_gate text;
alter table build_profile add column if not exists loop_retries integer;
