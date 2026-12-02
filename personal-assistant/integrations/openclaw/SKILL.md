---
name: pa
description: The user's personal context layer. Use for anything about what they owe people, what people owe them, what was said in a meeting or thread, which repo a piece of work belongs to, or to hand work to a Build agent. Triggers - "what's on me", "what did X ask", "brief me", "take that on", "dispatch", "what did we decide about", "who is X", "draft a reply".
---

# pa — the context layer

Everything here runs through the `pa` CLI. Do not query the database directly and do not
reimplement dispatch: one implementation of every behaviour, or the chat surface and the
terminal will eventually disagree about what `pa do` means.

Run commands from the tool directory (`C:\repos\dev-tools\personal-assistant`) as
`node bin/pa.js <command>`.

## Knowing what is going on

| Ask | Command |
|---|---|
| "what's on me", "brief me", "where am I" | `pa brief` |
| "what came in", "anything new" | `pa inbox` |
| "tell me about #42" | `pa show 42` |
| "what did we decide about X", "find that thread" | `pa search <words>` |
| "who is Sam", "what does Sam want" | `pa who Sam` |
| "which repos do you know" | `pa projects` |

`pa brief` is the right answer to most open-ended status questions. Read it and summarise it in
your own words; do not paste it verbatim unless asked.

## Correcting a wrong guess

Commitments carry a repo the distiller guessed. When one is wrong — and `pa inbox` marks the
shaky ones with `?` — fix it once:

```
pa show 42 --project estimating-api
```

That both sets the repo and learns the phrase the ask actually used, so the next message worded
the same way resolves silently. Offer this whenever the user says the repo is wrong.

## Dispatching work

```
pa do 42                                        # from a commitment
pa do --task "..." --repo C:\repos\x --profile quick-fix
```

Every start is one Build agent (Claude Code, or opencode for an opencode model) in its own
worktree on a new branch. It opens a **draft** PR or writes a report and never merges; Jarvis
checks its "done" (the repo's tests and CI for code) before the run counts as done. Pick a
profile when the user said what kind of work it is: `quick-fix`, `feature`, `report`,
`research` (read-only), `chore`, `quick` (`pa profile list`). `--mode`, `--via` and the other
old factory flags are refused. `pa propose 42` puts the work on a card for the user to start
instead; offer that when they sounded unsure.

## While a run is going

| Ask | Command |
|---|---|
| "how's it going" | `pa run list`, `pa run status 7` |
| "tell it to..." | `pa run send 7 "<text>"` |
| "it asked something" | `pa run reply 7 "<answer>"` (only with the user's answer) |
| "stop it" | `pa run stop 7` |

`pa run send` is how the user steers a stuck agent without leaving the conversation. Pass their
words through; do not rewrite them into your own phrasing. `pa runs`, `pa review`, `pa land`
and `pa drop` are for the older runs only (Claude sessions started before Build).

## Replying to whoever asked

```
pa reply 42           # a reply to commitment 42's ask
pa draft 7            # a report on what older run 7 did (not a Build run)
pa drafts             # what is pending
pa send 12            # interactive, and the only thing that sends
```

**You must never call `pa send`.** It exists as a deliberate human act; it prompts for
confirmation and it is not yours to confirm. Draft, show the user the draft, and stop.

## When something is not working

`pa doctor` reports what is configured, which sources are stale, and what failed. If mail, calendar
or Teams fail, `pa login` checks the Microsoft 365 connector; the fix is for the user to
authenticate it in Claude Code (`/mcp` → claude.ai Microsoft 365 → Authenticate) — say so
rather than retrying.
