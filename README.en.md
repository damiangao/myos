# myos

**A personal agent harness that learns from experience.**

myos runs in your terminal and records what the agent did. You can review those records to see whether a change helped the next time you tackled a similar task.

> **Status: early, used by its author.** Daily agent basics (TUI, tools, multi-turn, abort, session
> resume, skills, memory) run today; they are being validated against real work. Turning trajectories
> into reusable recipes has not started.
> Chinese version: [README.md](README.md)

## Why another agent CLI

Existing agents are good at *this one task*. myos cares about the **second time**:

- after you have done something three times, can it become a reusable practice
- after you change that practice, did it improve or merely change
- is the improvement bigger than the noise

So every action becomes an event, every change needs an assertion, and measurement decides whether it
is kept or rolled back. An "optimisation" without measurement is not an optimisation.

## Quick start

```bash
git clone https://github.com/damiangao/myos.git
cd myos
npm install
npm link            # then `myos` works from any project directory

cd ~/your-project   # cwd is the workspace, same as pi
myos                # interactive TUI
```

`myos` uses Undici with `HTTP_PROXY` and `HTTPS_PROXY`, falling back to `httpProxy` in `~/.pi/agent/settings.json` for each unset variable. Use `NO_PROXY` for direct connections or `NODE_USE_ENV_PROXY=0` to skip automatic configuration.

Node ≥ 24 only. The default `weak` tier is OpenRouter's `meta/muse-ember:floor` (max), using `OPENROUTER_API_KEY`; `strong` is `gpt-6.3-astra`, using `MYOS_NEXUS_KEY`. If a key is missing, startup names it and exits with code 3 — set it, then rerun `myos`. Do not type the key on the command line (it enters shell history): run `read -s OPENROUTER_API_KEY`, paste the key (no echo), then `export OPENROUTER_API_KEY`, and rerun `myos`; same for `strong` with `MYOS_NEXUS_KEY`.

```bash
myos                # fresh session (every launch is new; the old tier is not inherited)
myos -c             # continue the current session; myos --resume <id> resumes a session
myos --plain        # long-lived REPL without TUI (pipes, remote, debugging)
myos chat "..."     # one-shot run, does not inherit the previous session
myos ls             # projects and sessions at a glance
myos state          # machine section of STATE.md
myos feedback       # review recorded judgements
```

## In-session commands

| Command | Purpose |
|---|---|
| `/init` | let the agent read the repo and write `AGENTS.md` from what it actually read |
| `/model [name]` | switch model; without an argument lists tiers, named models, `provider/model` |
| `/thinking [level]` | show or set the thinking level, validated against the current model |
| `/settings` | In fullscreen mode, choose the default model and thinking level for weak or strong. Esc cancels. Changes in `~/.myos/tiers.yaml` apply to new sessions and delegations. Current and resumed sessions keep their settings. |
| `/new` `/resume <n>` | new session / switch session |
| `/reload` | reload extensions and skills |
| `/trust` | remember this directory's project trust |
| `/note <text>` | record a judgement, bound to the most recent run |
| `/goal [--minutes 1..120 --rounds 1..20] <objective> [:: file1,file2]` | start an explicit goal; default 60 minutes and 10 continuations (at most 11 rounds including the initial round). The host auto-continues only after the previous round really ended; it stops with a reason when all allowed files actually changed, on `GOAL_BLOCKED` / `GOAL_REVIEW`, after two rounds without new evidence, or at the round/time limit. Goal state and remaining quota persist per session; background delegates are waited without blocking foreground input, all-success wakes one auto-continuation, and failure/cancellation/user change/deadline/exhausted quota dispatch nothing new. The ordinary per-turn timeout defaults to 10 minutes (`MYOS_TURN_TIMEOUT_MS` overrides it); a goal without a legal explicit value uses its remaining total time, and a legal explicit value still caps the round. |
| `/goal status` `/goal pause` `/goal resume [--minutes N] [--rounds N]` `/goal clear` | view, pause, resume (inherits remaining quota by default), or clear the current goal; after a pause or interrupt a new instruction takes precedence and the old goal waits for explicit resume |
| `/delegate [list\|status <id>\|cancel <id>\|reply <id> <question-seq> <answer>\|guide <id> <guidance>]` | view, stop, answer, or guide this session's background delegate jobs: stable job id, status, public progress, pending questions, handoff records, result reference, and parent-run attribution |
| `/exit` | quit |

## Configuring models

`profiles/default.yaml` maps tiers to concrete models; recipes name tiers, never model ids:

```yaml
tiers:
  weak:
    provider: openrouter
    model: meta/muse-ember:floor
    baseUrl: https://openrouter.ai/api/v1
    thinking: max          # default thinking level for new sessions
  strong:
    provider: nexus-codex
    model: gpt-6.3-astra
    baseUrl: https://…/codex_pro
    apiKeyEnv: MYOS_NEXUS_KEY
    contextWindow: 272000  # above this the relay bills at the higher tier (astra tiers like sol)
    thinking: low
```

Keys never enter the repo: myos reads `apiKeyEnv` first (`strong`: `MYOS_NEXUS_KEY`), then `<PROVIDER>_API_KEY` when unset (default `weak`: `OPENROUTER_API_KEY`), then `~/.pi/agent/auth.json`. Name the variable only; never write the key value.

## Delegation roles and structured parallel tasks

Legacy `delegate(task)` / `delegate(tasks: [string])` calls keep their behavior (weak tier by default, optional `role`). Structured parallel items are objects in `tasks` with a stable `id`, `task`, `deliverables`, `forbidden` changes, `role`, `model`, and `thinking`; duplicate IDs, missing fields, unknown roles, unconfigured models, or invalid thinking levels reject the whole batch before any child conversation or model request is created.

Role defaults live in the profile's `roles` mapping (the default profile's real routes are unchanged); per-item `model`/`thinking` override the role default and must name a model configured by the profile (`weak`, `strong`, or a named model):

```yaml
roles:
  scout:
    model: weak
    thinking: low
  reviewer:
    model: strong
    thinking: high
  docs:
    model: muse
    thinking: medium
```

The foreground core keeps the main session as the only writer and children read-only (`read` / `grep` / `find` / `ls` / `skill`). A child reports a short public progress line through `report_progress`; progress and explicit terminal states (completed / failed / interrupted / timeout) are visible in both the TUI and plain mode. Results keep slot order with stable IDs, so out-of-order completion stays paired. Delegate slots, the eight-children-per-parent-run cap, read-only tools, and the actual route (model and thinking level) are verified on crash recovery replay; a changed route fails closed instead of reusing or spawning another child. Goal audit treats missing, failed, interrupted, or timed-out structured results as blocking, while completed tasks count toward the goal's delegation total.

A child answer that is empty, whitespace-only, or truncated (`stopReason=length`) fails on both foreground paths, at background finalize, and at guided follow-up finalize, keeping its failure evidence (truncated excerpt, `stopReason`, usage, and child conversation attribution); an older answer is never substituted as the result. Legacy string tasks with a `role` route through the `profile.roles` default model and thinking level just like structured items; an explicit `tier: strong` or per-item `model`/`thinking` override wins, and a missing role default (or a runtime without route resolution) safely falls back to the legacy tier route. Goal audit separates a not-started parameter rejection (the tool refused the whole batch before creating any child) from a real execution failure: the former is not a delegation failure, and only a complete verified correction for the same stable task id in the same round recovers it — another task's success covers neither a real failure nor an uncorrected rejection. When the user explicitly requires an independent review, the main session delegates the review itself to a structured read-only `reviewer` child instead of self-reviewing; ordinary tasks get no extra review delegation.

Explicit `background: true` hands read-only items to durable background tasks: the tool returns a stable `bg-…` job id immediately and the main session keeps accepting new input. Each background task owns its child conversation through `pi-durable`, writes `report_progress` updates into its job document, and on completion records a durable `myos.delegate.notice` entry in the parent conversation plus a `task.notice` event on the parent run; plain/TUI prints one completion/failure/cancel line while idle. Background job progress/terminal events belong to the job run and carry parent session/run attribution. The `delegate_status` / `delegate_cancel` tools are scoped to the caller's conversation (the conversation that executed the tool call), while `/delegate list|status|cancel` acts on the current session; cancellation cascades to the child conversation, unknown/terminal/foreign jobs are neither listed nor cancellable, and nothing further is scheduled. Background jobs share the same eight-per-parent-run quota, read-only tools, and role/model route validation as foreground delegation. Restart replays the same durable task and child: the submitted child request is deduped by its stable requestId, so no second child or input is created and a committed answer is reused; however, a model request that was still in flight and uncommitted at crash time may be resent once after resume, and whether the provider bills an interrupted request depends on the provider, so "never resend or charge twice" cannot be guaranteed. A Goal round that hands work to live background delegates enters `waiting-background`: waiting does not block foreground input, so the main session can still receive new messages; once every waited job succeeds the host wakes exactly once and auto-continues the next round; any failure/cancellation, new user instruction, `/goal pause` / `/goal clear`, goal deadline or exhausted round quota dispatches no new round; a waiting goal at restart enters the existing recovery confirmation (zero requests until confirmed, and goal/quota changes during confirmation invalidate the decision). Unconfirmed delegations that cannot be mapped to verifiable background jobs still stop in `paused-delegation` instead of releasing early.

Background read-only children also support bidirectional collaboration: a child can use the background-only `ask_parent` tool (`text`) to ask a question and park until the parent answers, the job is cancelled, or the hard deadline arrives. The parent model answers with `delegate_reply` (job id + question sequence) and guides proactively with `delegate_guide`; CLI users run `/delegate reply <id> <seq> <answer>` and `/delegate guide <id> <guidance>`. Questions, answers, and guidance are stored in the job document's `handoffs` and as durable `myos.delegate.handoff` entries in the parent conversation with the job id and a per-job monotonic sequence: each question wakes at most once, each answer is delivered once, and each guidance is admitted once as a child steer. Ownership follows the tool-call conversation / current session, so cross-session answers and guidance are refused; cancelled or terminal jobs refuse handoffs and close unanswered questions. Ordinary non-Goal sessions only print question/reminder notices while idle and never wake the parent model; an explicit Goal waiting on background jobs wakes the parent once for a new question (bounded by the goal's persisted round quota and deadline, never repeated for the same sequence), returns to waiting after the answer, and then wakes once for the all-success continuation as before; without new authorization neither child nor goal is restarted. Background children get a hard wall-clock deadline (default 15 minutes, override with `MYOS_DELEGATE_BG_TIMEOUT_MS`): expiry records `timeout`, aborts the child conversation, closes pending questions, and never restarts the child. Silence beyond the idle window (default 60 seconds, override with `MYOS_DELEGATE_BG_IDLE_REMIND_MS`) only emits a reminder and never restarts the job (`report_progress`, questions, answers, and guidance refresh activity). Actual limits: non-Goal questions do not auto-wake the model, so they need `/delegate reply` or a later parent turn calling `delegate_reply`; question wakes share the Goal's continuation quota and deadline; idle reminders rely on host polling (plain/TUI poll); the hard deadline covers background children only (foreground children stay under the parent turn timeout); guidance is delivered as a child steer, so guidance arriving at the final boundary may start one extra child run, and the background job waits (within its hard deadline) for the child conversation to become idle before recording the latest final answer text.

Above the editor, the fullscreen UI keeps a compact persistent subagent panel (at most 6 rows, shrinking with terminal height): each row shows the child task summary, turn/attempt identity (identical tasks in one turn are numbered `attempt N`), role/model, runtime duration, and structured status (queued / running / waiting-for-parent / executed / failure / interrupted / timeout). Foreground tasks are scoped by turn, so the same slot in a later turn is a new record; background jobs dedupe by `bg-…` id and keep refreshing while the main turn is busy. Clicking the panel header folds it into a single live summary line; clicking a task row expands its result or error verbatim; when history exceeds the panel, clickable prev/next pager rows page through it and an expanded task stays pinned; an overlong detail pages with clickable up/down rows through every line (long lines wrap by display width). Fold state, expansion, and the editor draft survive refreshes. Runtime duration only appears with a reliable start time; without one it reads "unknown duration" and never uses a creation time; queue time is never counted as runtime. Detail results keep their newlines, line count, and trailing conclusion without putting the full text into the persisted progress events. The panel only reads task snapshots: it never consumes completion notices, never wakes the goal, and never issues a model request. Execution completion is not a review pass; the panel never infers a verdict — review text is reviewable only in the detail. With no tasks the panel stays hidden. Plain mode shows no panel.

## Docs

- [Design](docs/DESIGN.md) — thesis, scope, concept model, architecture, roadmap
- [Working agreement](docs/WORKING-AGREEMENT.md) — what a loop is, who owns assertions, stage gates
- [Recipe format](docs/spec/recipe-format.md) · [Event model](docs/spec/event-model.md) · [Harness](docs/spec/harness.md)
- [Parity review vs pi](docs/reviews/pi-parity.md) — what is borrowed, what is owned
- [Trial checklist](docs/reviews/trial-checklist.md) — what counts as "basic capability is enough"

## Relationship to pi

The bottom layer uses `pi-ai` (model calls) and `pi-durable` (session state and tasks) instead of
re-implementing them. myos owns the policy layer: system prompt, tool set, permissions, compaction,
tiers, measurement. **Only what you own can be changed by measurement.** The `pi` CLI stays as a
control arm: the same tasks run on both, compared on score and cost.

## License

MIT
