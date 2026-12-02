-- Build run trees and the secrets guard (PLAN.md D41, D42). The Postgres twin is sql/055.
--
--   build_run.parent_run_id   the Build run that started this one (`pa run spawn`, or `pa do` inside a run), or null
--   build_run.root_run_id     the tree's first run (null on a root: the run is its own tree)
--   build_run.depth           0 for a run somebody started, 1 for its child, 2 for a grandchild (PA_BUILD_MAX_DEPTH, default 2)
--   build_run.tree_cap_usd    on a root: the cost cap of the whole tree (null = the root's own cost_cap_usd)
--   build_run.secret_guard    on | off: whether the run launched with the secrets guard (a child of a guarded run is guarded)
--   build_profile.secret_guard   on | off; null = on: a run of the profile cannot read .env files, keys and
--                             credential files (src/build/secretGuard.ts); programs it runs still load them

alter table build_run add column parent_run_id integer;
alter table build_run add column root_run_id integer;
alter table build_run add column depth integer not null default 0;
alter table build_run add column tree_cap_usd real;
alter table build_run add column secret_guard text;
create index if not exists build_run_parent_idx on build_run (parent_run_id);
create index if not exists build_run_root_idx on build_run (root_run_id);

alter table build_profile add column secret_guard text;
