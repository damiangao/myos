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
