<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/logo-dark.svg">
  <img src="docs/assets/logo.svg" alt="myos logo" width="320">
</picture>

</div>

<p align="center"><strong>A personal agent harness that learns from experience.</strong><br>
Work in your terminal; every run is recorded as events, so the next similar task can compare approaches.</p>

<p align="center">
  <a href="README.md"><strong>English</strong></a> ·
  <a href="README.zh-CN.md">简体中文</a>
</p>

<p align="center">
  <a href="#quick-start">Quick start</a> ·
  <a href="#example">Example</a> ·
  <a href="#features">Features</a> ·
  <a href="#vision-vs-today">Vision vs today</a> ·
  <a href="#architecture">Architecture</a> ·
  <a href="#roadmap">Roadmap</a> ·
  <a href="#docs">Docs</a> ·
  <a href="#contributing">Contributing</a> ·
  <a href="#license">License</a>
</p>

<p align="center">
  <a href="https://github.com/damiangao/myos/stargazers"><img alt="stars" src="https://img.shields.io/github/stars/damiangao/myos?label=stars"></a>
  <a href="https://github.com/damiangao/myos/forks"><img alt="forks" src="https://img.shields.io/github/forks/damiangao/myos?label=forks"></a>
  <a href="https://github.com/damiangao/myos/issues"><img alt="open issues" src="https://img.shields.io/github/issues/damiangao/myos?label=open%20issues"></a>
  <a href="https://github.com/damiangao/myos/blob/main/LICENSE"><img alt="license" src="https://img.shields.io/badge/license-MIT-blue"></a>
  <img alt="node" src="https://img.shields.io/badge/node-24%20recommended-green">
</p>

> **Status: early, used by its author.** Everyday agent basics — TUI, tools, multi-turn, abort,
> session resume, skills, memory recall, delegation, goals — run today and are being validated
> against real work. **Turning trajectories into reusable recipes has not started** (see
> [Vision vs today](#vision-vs-today)).

![myos TUI against a local fake upstream (offline, no API keys, sanitized temp project)](docs/assets/terminal.png)

<p align="center"><em>Real local TUI, scripted fake upstream, temp project — no paid model calls.</em></p>

<a id="quick-start"></a>

## Quick start

Use **Node 24** (the tested version; the locked Undici 8.12.4 requires Node ≥ 22.19.0, and other versions — including 22.x — are not tested). No build step — the CLI runs TypeScript directly.

```bash
git clone https://github.com/damiangao/myos.git
cd myos
npm install
npm link            # then `myos` works from any project directory

cd ~/your-project   # cwd is the workspace, same as pi
myos                # interactive TUI
```

Model keys (set the variable, never the value — do not type keys on the command line, they enter shell history):

```bash
read -s OPENROUTER_API_KEY   # paste, no echo (weak tier, OpenRouter)
export OPENROUTER_API_KEY
myos                         # strong tier uses MYOS_NEXUS_KEY the same way
```

If a key is missing, startup names it and exits with code 3 — set it, then rerun `myos`.
`myos` uses Undici with `HTTP_PROXY`/`HTTPS_PROXY`, falling back to `httpProxy` in
`~/.pi/agent/settings.json`; `NO_PROXY` forces direct connections, `NODE_USE_ENV_PROXY=0` disables auto-configuration.

```bash
myos                # fresh session (every launch is new; the old tier is not inherited)
myos -c             # continue the current session; myos --resume <id> resumes a session
myos --plain        # long-lived REPL without TUI (pipes, remote, debugging)
myos chat "..."     # one-shot run, does not inherit the previous session
myos ls             # projects and sessions at a glance
myos state          # machine section of STATE.md
myos feedback       # review recorded judgements
myos --help         # full command list (check / run / show / coverage / otel check / …)
```

Full in-session command reference, model configuration, and delegation semantics:
[Commands, models, and delegation](docs/guides/commands.md).

<a id="example"></a>

## Example (offline, no model needed)

Recipes are validated and run without any model call when every node is deterministic.
Run these from the cloned repo root (the same directory as `README.md`):

```bash
node src/cli.ts check examples/demo.recipe.yaml
# OK demo: 2 nodes, 3 fields

DEMO_HOME=$(mktemp -d)   # fresh data directory
RUN_ID=$(node src/cli.ts run examples/demo.recipe.yaml --input examples/demo.input.json --home "$DEMO_HOME" | awk '{print $1}')
# e.g. RUN_ID=r-aaacb81e, run prints "r-aaacb81e ok"

node src/cli.ts show "$RUN_ID" --home "$DEMO_HOME"
# 0001 run.started
# 0002 node.started  echo
# 0003 node.succeeded  echo
# 0004 node.started  upper
# 0005 node.succeeded  upper
# 0006 run.finished
```

`demo.recipe.yaml` wires two test nodes (`test.echo`, `test.upper`) through shared state
(`name → shout → final`); the run is recorded as events in the store. Always pass the
same `--home` to `show` as you passed to `run` — without it, `show` looks in the current
project's home and reports the run as missing. See [recipe format](docs/spec/recipe-format.md) and
[examples](examples/demo.recipe.yaml). Agent-backed recipes (`agent.session@1`) do need a
configured model tier — see [Configuring models](docs/guides/commands.md#configuring-models).

<a id="features"></a>

## Features

| Area | What you get today |
|---|---|
| Interactive TUI | Fullscreen chat with transcript, editor, footer (usage / cost / context fill, model + thinking level), subagent panel, mouse fold/expand/paging |
| Headless modes | `myos --plain` REPL and `myos chat "<message>"` one-shot; `myos check/run/show` for recipes |
| Tools & permissions | `read` / `write` / `edit` / `bash` / search trio (`grep`/`find`/`ls`) / `skill`; shell deny-list (`git push`, `git reset --hard`, recursive `rm` of absolute paths, …) |
| Sessions | Fresh by default; `-c` / `--resume <id>` / `/new` / `/resume`; crash-recovery confirmation with zero requests until you choose continue or abandon |
| Delegation | `delegate` foreground + durable background children (read-only, capped at 8 per parent run), structured parallel tasks with stable ids, `report_progress`, bidirectional `ask_parent` / `delegate_reply` / `delegate_guide` |
| Goals | `/goal` with persisted quota (default 60 min, 10 continuations), auto-continue after a round truly ends, stop reasons (`GOAL_BLOCKED`, `GOAL_REVIEW`, no new evidence, limits) |
| Memory recall | OpenViking-backed recall via `ov find` (first user message only, budgeted, read-only); degrades to no memory when `ov` is unavailable; `--no-memory` disables it for controlled comparisons |
| Judgements | `/note` records a judgement bound to the latest run; `myos feedback` reviews them; `myos state` maintains the machine section of `STATE.md` |
| Recipe runtime | `check` / `run` / `show` with event store (JSONL + SQLite), deterministic-node execution, per-run attribution |
| Observability | `myos otel status` shows whether OTLP config is set (process env or private `~/.myos/otel.env`, never prints secrets); `myos otel check` sends a probe trace and prints its `traceId`; `myos coverage` reports MYOS active time vs total |
| Model tiers | `weak` (OpenRouter) / `strong` tiers + named models in [`profiles/default.yaml`](profiles/default.yaml); `/model`, `/thinking`, `/settings` (persisted to `~/.myos/tiers.yaml`) |

<a id="vision-vs-today"></a>

## Vision vs today

myos exists for the **second time** you do something: after three repetitions, can the work
become a reusable practice; after you change it, did it improve or merely change; is the
improvement bigger than the noise? The thesis, concept model, and falsification criteria are
in [Design](docs/DESIGN.md) — every action becomes an event, every change needs an assertion,
and measurement decides keep vs rollback.

| Vision | Today (honest status) |
|---|---|
| Solidify trajectories into recipes (process discovery from ≥ 3 trajectories) | **Not implemented.** Recipes can be written, checked, and run — nothing generates them from history yet |
| Evolve recipes under measurement (noise floor, judge reliability, keep/rollback) | Measurement parts exist (rubrics, judge, paired comparison); the evolution loop that acts on them does not. The current judge shares a model family with the strong tier, so scores carry a same-family bias warning |
| Daily terminal agent that replaces the routine path | Runs daily for its author; the trial-acceptance gate (12-item checklist + subjective questions) is **not yet passed**, and M2 work is gated on it |
| External memory as asset-like context | Recall only; **write-back is not wired** (writes go through OpenViking's own plugin) |
| MCP integration | Planned, usage lowest — **not started** |

In short: myos is a working terminal agent with event recording today; the learning loop
(the reason it exists) is design + measurement scaffolding, not a running feature.

<a id="architecture"></a>

## Architecture

```mermaid
flowchart TB
  CLI["src/cli.ts<br/>myos entry, exit codes 0-5"] --> Sess["harness/session.ts<br/>HarnessSession, recovery gate"]
  Sess --> Reg["harness/registry.ts<br/>tools, permissions, prompts"]
  Sess --> Store[("store/events.ts<br/>JSONL + SQLite events")]
  CLI --> PI["pi-ai / pi-durable / pi-tui<br/>model calls, session state, TUI"]
  Sess --> PI
  Sess --> Mem["harness/memory.ts<br/>OpenViking recall (ov find)"]
  CLI --> Recipe["core/parse + runtime/run<br/>recipe check / run / show"]
  Recipe --> Store
  CLI --> Eval["eval/ + telemetry/otlp.ts<br/>judge, coverage, OTLP traces"]
```

**Relationship to pi.** myos borrows the foundation instead of re-implementing it: `pi-ai`
(model calls), `pi-durable` (session state and background tasks), `pi-tui` (fullscreen UI).
myos owns the policy layer — system prompt, tool set, permissions, compaction, tiers,
measurement. Only what you own can be changed by measurement. The `pi` CLI stays as the
control arm: the same tasks run on both and compare on score and cost. See
[parity review](docs/reviews/pi-parity.md) and [deps](docs/spec/deps.md).

<a id="roadmap"></a>

## Roadmap

Sequenced by the current gates — nothing below the gate jumps the queue:

1. **M2 trial acceptance** — 3 real tasks judged on human interventions and stuck points vs pi ([trial checklist](docs/reviews/trial-checklist.md)); M2 also requires daily-path experience to beat pi.
2. **First solidification** — process discovery: induce the main path from ≥ 3 trajectories into a recipe with its own assertions.
3. **First evolution experiment** — model allocation (the upgraded downgrade scan): measure whether tier assignment changes hold up against the noise floor.
4. **MCP, as needed** — lowest usage; connect an existing implementation rather than building one.

See [Design §1–2](docs/DESIGN.md) for the falsification criteria and generation-length rules.

<a id="docs"></a>

## Docs

- [Commands, models, and delegation](docs/guides/commands.md) — full in-session reference, tier config, delegation detail (also in Chinese: [commands.zh-CN](docs/guides/commands.zh-CN.md))
- [Design](docs/DESIGN.md) — thesis, scope, concept model, architecture, roadmap
- [Working agreement](docs/WORKING-AGREEMENT.md) — what a loop is, who owns assertions, stage gates
- [Recipe format](docs/spec/recipe-format.md) · [Event model](docs/spec/event-model.md) · [Harness](docs/spec/harness.md)
- [Parity review vs pi](docs/reviews/pi-parity.md) · [Trial checklist](docs/reviews/trial-checklist.md)

<a id="contributing"></a>

## Contributing

Issues and pull requests are welcome. By project rules: run `npm test` and `npm run typecheck`
before submitting (both must exit 0); `spec/` assertions are human-owned and must not be
changed without a human present — put implementation assertions in `tests/`; code comments are
English only; offline tests (`spec/`, `tests/unit/`) must not make network or real-model calls.

```bash
npm test                    # spec + unit (offline)
npm run typecheck           # tsc --noEmit — the release gate
npm run check:comments      # comments must be English
```

<a id="license"></a>

## License

[MIT](LICENSE)
