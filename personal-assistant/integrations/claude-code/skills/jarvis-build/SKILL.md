---
name: jarvis-build
description: Hand a task to Jarvis's Build agents instead of doing it here - "hand this to Build", "spawn a builder", "run this in the background", "start a Build run", "split this into Build runs", or a large or independent piece of work that should run on its own branch with its own checks while this session goes on. Starts one Build run (a fresh Claude Code or opencode agent in its own git worktree, checked by Jarvis's Loop), returns its run id, and later reads its result.
---

# Hand work to Build

Build is Jarvis's way of doing a task: ONE fresh agent per task, in a termhub session, on a new branch in its
own git worktree. When it says done, Jarvis checks it (the Loop: for code, the repo's tests and CI on the
pushed commit; for a report, that its cited files exist) and retries with a fresh agent up to twice before
handing it back to the owner. The owner watches it on the Build board (`/factory` on the dashboard).

The command is `{{pa}}` (call it `pa` below).

## Start a run

```
pa do --task "<the whole task, in plain words, with what done means>" --repo <path of a checkout> --profile <recipe>
```

Recipes (`--profile`):

- `quick-fix`: a small fix on a branch; closes when tests and CI pass; one retry.
- `feature`: new behaviour or a real fix (reads the code first, draft PR); tests and CI; two retries.
- `report`: a read-only report (no code change); the report's cited paths are checked; one retry.
- `research`: read-only investigation; the report comes back as the run's result.

Optional: `--model haiku|sonnet|opus|fable` or a model-stack tier (opencode), `--effort low|medium|high`.
Leave `--repo` out for a task that touches no repository. It prints `run #<id>` and the session link: tell the
user the id. Write the task so a stranger could do it: the agent sees only these words (and the card's, with
`pa do <card id>`), not this conversation.

In the Ask chat (the PA chat), use the `build_start` tool instead: `{task, repo, profile}`. Same run.

## Follow it and read the result

- `pa run status <id>`: state, cost, the Loop's checks (tests, CI link), its children, and the result.
- `pa run wait <id> [<id>…]`: blocks until those runs' Loops end, at most 8 minutes (`--timeout-min n`, up
  to 60); call it again while they work. It prints each result line.
- `pa run list`: live runs. `pa run reply <id> "<answer>"`: answer a run that asked or is blocked (it may be
  waiting on the owner: say so rather than answering for them unless they told you to).
- `pa run stop <id>`: stop it (and the runs it started).

States: `running`, `waiting` (asked a question), `verifying` (Jarvis is checking), `blocked` (needs the owner),
then `done`, `failed` (a check still failed after the last retry: handed back to the owner) or `stopped`.

## Inside a Build run

If you ARE a Build agent (`$JARVIS_RUN_ID` is set), `pa do` and `pa run spawn --task "…"` start a CHILD run:
linked to yours, at most 2 levels deep, sharing your cost cap, and you are told in your session when it ends
(`pa run children`, `pa run wait`). Split off only independent pieces (no files shared with yours); never a
planner/reviewer step of your own change. Small or tightly coupled parts: use subagents.

## Do not

- Do not start a run for something this session can do in a few minutes.
- Do not start several runs on the same files: their branches will conflict.
- Do not read `.env` or key files to pass a value to a run: Build agents cannot read secret files either
  (programs they run still load them). If a run needs a credential the owner must provide it.
