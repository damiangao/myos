# Agent 模型路由 Phase 1 实施计划

Two hard acceptance requirements frame this plan. MYOS stores a child’s physical model in its replay fingerprint, so a replay must reuse the original decision. And one child can make several provider requests, so reserving quota once at child creation would undercount tool continuations and retries.
**Phase 1 should deliver opt-in routing for MYOS delegates, background delegates and recipe nodes, backed by a host-neutral routing kernel and a shared SQLite quota governor.** Keep the main conversation on its existing model-selection path. The critical implementation dependency is proving per-provider-request accounting through the installed durable runtime before enabling quota-limited routes.

**Phase 1 closeout narrowing (user-approved 2026-12-19, after architecture review):** cross-crash/recovery and per-HTTP enforcement proof for background limited jobs is **not** an acceptance gate. The quota ledger's product semantics are local sharing, atomic reserve/settle, 429/upstream backstop and conservative estimation, documented as such. Limited background jobs fail closed (refused before submit/finalize and before scheduler resume, zero sends) and interrupted limited foreground generations are refused at the delegate replay point (before any wait/submit, zero new sends, child aborted) instead of claiming a hard guarantee; completed replays are retained. Reviewer verification targets product behavior and absence of false claims, not hypothetical crash/recovery boundaries.

**1. Repository findings and constraints**

See the [v2 design](./flexible-model-routing.md) and [working agreement](../WORKING-AGREEMENT.md).

| Observed fact | Implementation consequence |
|---|---|
| [profile.ts](../../src/harness/profile.ts) requires concrete weak/strong tiers and role models. [tiers.ts](../../src/harness/tiers.ts) separately applies user model overrides. | Add optional bindings without replacing concrete profile references or changing startup defaults. |
| [delegate.ts](../../src/harness/delegate.ts) atomically binds child slots, fingerprints the physical model and verifies replay. | Preserve slot identity and the eight-child limit. Persist routing decisions and reuse them before evaluating dynamic policy on replay. |
| [models.ts](../../src/harness/models.ts) indexes credentials and providers by provider ID. Its existing key reader can access Pi auth. | Multiple accounts for one provider require an explicit host mapping; never silently share credentials. Explain and tests must not invoke the real key reader. |
| [registry.ts](../../src/harness/registry.ts) already installs a generation `afterResponse` hook. Installed `pi-durable/dist/harness/generation.js` executes `beforeRequest` before `streamSimple` and classifies retries separately. | Investigate hooks for accounting; their existence alone does not prove a denied request can be prevented or that every attempt is observable. Preserve region-denial normalization. |
| [agent-impl.ts](../../src/runtime/agent-impl.ts) selects the recipe tier and calls `runInHarness`. CLI constructs the delegate runtime separately. | Integrate both dispatch paths through one adapter. |
| `loops/index.md` and the directory listing end at 0246; neither 0247 nor 0248 exists locally. | Reserve **0248-flexible-model-routing**. The other branch's use of 0247 and the supplied base SHA are user-provided facts, not independently verified Git metadata. |

Use Node 24 native TS, existing YAML support and `node:sqlite`; no build step or dependency update. No edits to `spec/`, default provider activation, live configuration, real auth, network tests or Git push. All code comments in English.

**2. Proposed interfaces and boundaries**

Create `src/route-core/` with no imports from MYOS, Pi, provider SDKs or UI modules.

| Module | Public contract |
|---|---|
| `types.ts`, `policy.ts` | `parsePolicy(yaml)`, `loadPolicy(path)`, `validatePolicy(raw, capabilities?)`, immutable `CompiledPolicy`, path-specific diagnostics and deterministic `policyRev`. Version the policy, decision and state formats independently. |
| `schedule.ts`, `resolve.ts` | `resolveRoute(policy, name, {now, quota, health, availability, pinned?}) → Decision \| NoCandidateError`. Pure and deterministic; return structured skip/select reasons, physical identity, thinking, effective price and factor. |
| `providers/types.ts`, `deepseek.ts`, `openrouter.ts` | Versioned rule packs, validity dates, price overrides, schedule definitions, quota-source normalization and response classification. Policy overrides preset data. |
| `governor.ts`, `sqlite-governor.ts` | `snapshot`, `reserve`, `settle`, `quarantine`, plus health read/update and upstream reconciliation. Inject clock, storage path and optional quota source. Explicit result for denied reservation. |
| `paths.ts`, `index.ts` | Host-neutral defaults under `$XDG_CONFIG_HOME/model-router/policy.yaml` and `$XDG_DATA_HOME/model-router/quota.sqlite`, with standard home fallbacks and explicit path overrides. Export a small reusable API for future hosts. |
| `src/harness/routing.ts` | MYOS adapter: resolve account aliases and registered model capabilities, prepare decisions, claim reservations, persist routing metadata and translate decisions into existing physical `ModelRef` values. |

Loader validation: reject unsupported versions, malformed/secret-bearing fields, unknown references, account/provider mismatches, invalid IANA zones/windows, invalid prices and limits, empty routes, inheritance cycles and unsupported thinking. An invalid bound route fails explicitly. An unconfigured installation never loads policy or opens a ledger.

**3. Provider rules and quota correctness**

- DeepSeek: UTC weekday peak windows `[01:00,04:00)` and `[06:00,10:00)`, off-peak factor 0.5, weekends and valid Chinese holidays off-peak. Evaluate holiday dates in the calendar's declared zone. Missing/expired calendars warn and treat the day as non-holiday; expired pricing rules use full price. Do not fabricate a complete holiday calendar.
- OpenRouter: account-shared free limit, 20 RPM and daily fallback of 50 requests per account. Policy may explicitly override the fallback through the account's request-quota `daily` setting, including 1000 for a qualifying account. Fresh authoritative provider quota observations reconcile the local estimate; absent, stale or malformed observations use the configured fallback. Never infer 1000 from credentials, model selection or missing data. Parse nested `free_model_daily_requests` using synthetic fixtures. Implement locally in the rule pack; do not depend on the absent `src/decision/openrouter-protocol.ts`.
- MVP quota source: injected asynchronous refresh interface, cached observations, header/429 reconciliation, and deduplicated refresh scheduling. Unknown fields never imply unlimited quota. Live HTTP can remain disabled; any subsequent implementation requires explicit opt-in, bounded timeout and redacted diagnostics. Never probe synchronously during resolution.
- SQLite: private directory and 0600 database, WAL, busy timeout, versioned schema, short `BEGIN IMMEDIATE` transactions. Key resources by provider/account alias or opaque key alias plus limit; store no keys, prompts or raw responses. Separate offer health from resource quarantine.
- Atomically expire abandoned leases, check rolling 60-second and timezone-specific daily windows including active reservations, and claim a unique request ID. Make reserve/settle idempotent. Release confirmed unsent/uncharged failures; conservatively retain uncertain consumption. Only demonstrably unsent reservations may be released by lease expiry; a dispatched attempt with unknown settlement remains conservatively counted through its applicable quota window or authoritative reconciliation. Reconcile upstream counts without double-counting local in-flight work. Respect `Retry-After`/reset and use short health cooldowns for transient failures.
- A snapshot is advisory. If the first reservation loses a race, exclude that candidate and retry the next declared candidate before dispatch. Once dispatched, keep the offer sticky and reserve each subsequent provider request separately. Never switch silently within an active child or fall back outside the route.

**4. MYOS integration and compatibility**

Proposed binding shape: allow `roles.<role>.route`, optional profile routing settings containing `policyPath`, `statePath`, account mappings and `tierRoutes`, plus recipe `with.route`. Keep existing concrete tiers as startup and legacy defaults. Avoid changing the recipe specification or introducing model-selected policy expressions.

Precedence:

1. Explicit per-task concrete model wins; explicit thinking overrides the selected model's default and must be supported.
2. Preserve existing explicit legacy tier semantics: an explicit weak/strong bypasses role defaults and selects that tier's configured path.
3. Otherwise use the role or recipe route, then a configured tier route, then existing static resolution. When a role specifies both `model` and `route`, the concrete model wins and a non-fatal diagnostic identifies the shadowed route. Do not resolve or reserve quota for that route. A route-only role uses routing normally; test both cases.
4. An unavailable or invalid **configured** route returns an actionable error. Preserve legacy fallback only when there is no binding. Do not allow the current legacy role fallback to hide route exhaustion.

Keep `judge` and `judge_calibrate` concrete. Check every expanded candidate against relevant judge families; reject unsafe new bindings without changing existing unbound profile warning behavior.

For initial account mapping, use registered profile models and an injected credential-availability interface. Support disambiguated account-to-provider registrations where possible; reject ambiguous same-provider credential mappings until the registry can prove isolation. Never collapse different accounts merely because their model IDs match.

**Durability is the primary risk.** Keep preflight pure. For a fresh slot, acquire a short-lived first-request reservation before committing its physical selection; compensate unused reservations if batch validation, durable commit or submission fails. Persist the decision, policy revision, stable reservation identity and physical ref with the slot/background input. On replay, read existing bindings first, verify original arguments and stored identity, and reuse the stored decision regardless of current time or quota. Avoid writes to external SQLite inside retryable durable commit callbacks. A crash between stores must recover conservatively through idempotency and lease expiry: only demonstrably unsent reservations may be released, while a dispatched attempt with unknown settlement stays counted through its applicable quota window or authoritative reconciliation. Test a crash immediately before and after dispatch.

Wire the generation boundary through `registry.ts`, `session.ts`, `delegate.ts`, `background.ts` and recipe `run.ts` as required. Prove that a denied reservation prevents the provider call, that the first lease is consumed only once, and that tool continuations and durable retries obtain distinct attempt reservations. If durable hooks cannot guarantee this, stop and report a supported transport-wrapper design before enabling limited routes. Do not claim per-request quota enforcement from per-child accounting.

Keep `outcome.model` and durable agent settings physical. Add optional sanitized `decision` metadata to slot bindings, outcomes, `delegateEventPayload`, stream/task progress and recipe run output. Include route, offer, account alias, reasons, policy revision, effective prices and factor. Preserve existing fields for unbound runs. Estimate input/output/cache costs using offer pricing and the applicable factor once; distinguish estimated cost from genuinely provider-reported cost. Missing price is unknown, not zero.

Add lazy-loaded `myos route explain <name> [--at <ISO>]` in `src/cli.ts`. It validates configuration and reports ordered candidates, skip reasons, selected model, estimated local quota, cooldown/reset and price. No reservations, network, session creation or real credential reads; label unavailable credential information as unchecked. Minimal TUI scope is read-only `/routes` or `/route explain`, using the same formatter. Retain existing `/model`; defer main-session route switching and persistent auto mode.

**5. Sequential Worker cards — one writer, one loop**

Each card begins with offline failing implementation assertions and ends with targeted passing tests and a notes update. The same Worker owns all changes in order; no concurrent writers.

| Card | Files and dependency | Testable exit condition / stop rule |
|---|---|---|
| 0. Scope and runtime proof | `loops/0248-flexible-model-routing/{goal,design,notes}.md`, `loops/index.md`, `tests/unit/routing-runtime.test.ts`; inspect installed durable hooks. | Before creating loop files, inspect `loops/index.md`, existing loop directories, current branch, worktree status, HEAD and supplied base ancestry; record observed results separately from user-provided branch information. Use 0248 even if 0247 is locally vacant, because another unmerged branch reserves 0247. Stop on an actual 0248 collision or incompatible base; do not silently renumber or reset the branch. Record scope, rollback and approval provenance. Faux runtime proves the send boundary, denial, attempt identity and response/error observation. Stop if coverage cannot be established. |
| 1. Policy and resolver | `src/route-core/{types,policy,schedule,resolve,paths,index}.ts`, `tests/unit/routing-policy.test.ts`, `routing-resolve.test.ts`. | Invalid policies identify exact fields. Ordered selection, inheritance, pins, exhaustive no-candidate reasons and deterministic decisions pass with injected inputs. |
| 2. Rule packs | `src/route-core/providers/*.ts`, `tests/unit/routing-providers.test.ts`; depends on 1. | UTC boundary, weekend, holiday, expiry, nested quota parsing, malformed input and price override cases pass. No activation or HTTP. |
| 3. Governor | `src/route-core/{governor,sqlite-governor}.ts`, `tests/unit/routing-governor.test.ts`; depends on 1–2. | Independent SQLite clients contend for one remaining request; exactly one wins. Verify TTL, duplicate settlement, account isolation, RPM, daily resets, quarantine, health and reconciliation. Stop on any possible over-admission. |
| 4. Profile and adapter | `src/harness/{profile,tiers,models,routing}.ts`, `tests/unit/routing-bindings.test.ts`; depends on 1–3. | Existing profiles retain behavior, explicit overrides win, configured exhaustion fails closed, judge checks expand every candidate, credential ambiguity is rejected. |
| 5. Durable dispatch | `src/harness/{delegate,session,registry,background,run,stream}.ts`, `src/runtime/agent-impl.ts`, `src/cli.ts`, `tests/unit/routing-dispatch.test.ts`; depends on 0 and 4 (transitively 1–3, including the governor); all preceding cards must be green. | Faux foreground/background/recipe execution proves physical selection, actual-request quota enforcement, sticky continuations, replay without duplicate claims, cancellation compensation and unchanged unbound paths. Stop on any bypass or replay regression. |
| 6. Explain, pricing and closeout | `src/cli.ts`, relevant `src/tui/` command registration, pricing/event helpers, `tests/unit/routing-explain.test.ts`, `routing-cost.test.ts`, `docs/plan/flexible-model-routing-phase1.md`, loop records. | Explain is side-effect-free, paid choices are visible, costs distinguish estimates, all gates pass, rollback and remaining limitations are documented. |

Declare these scope globs before implementation. The main session records the user's prior approval of the v2 design and instruction to “start implementing” as authorization for this loop. Worker drafts the loop design and declares scope. The main session confirms that the draft faithfully reflects that authorization before transition to `in-progress`; no duplicate user approval is required for unchanged scope. Rookie reviews plan/task readability before implementation. The main session obtains independent Reviewer assessment of Card 0's runtime proof before proceeding, and of the completed implementation and validation evidence before closure. Worker resolves findings; the main session owns gate decisions. Material departures from the approved design require explicit resolution. If the same acceptance goal fails three repair rounds, preserve evidence and escalate; do not weaken tests. No unapproved `spec/` changes.

**6. Validation and delivery gates**

All tests use temporary HOME, MYOS_HOME, XDG config/data paths, injected clocks, synthetic model registries and fake quota sources. Exercise separate SQLite connections with real contention, preferably Node worker threads and a synchronization barrier. Include UTC 00:59/01:00/04:00/06:00/10:00, exact 60-second expiry, daily rollover in UTC and a DST zone, interrupted leases, unknown response status, 429 refresh deduplication, and two different mock hosts producing identical decisions from the same inputs.

Run in the isolated worktree:

```sh
node --test 'tests/unit/routing-*.test.ts'
npm run test:unit
npm run test:spec
npm run typecheck
npm run check:comments
npm test
npm run check
```

Require zero failures, typecheck exit 0 and full regression within five minutes. Run `npm run spec:verify` only in an appropriately isolated environment after checking its link/CLI prerequisites. Review `git diff --check`, changed scope and absence of runtime files or secrets. Record actual red/green outputs, timings, model/cost where available, gaps, design changes and zero acceptance edits in `notes.md` and `loops/index.md`. No live integration tests are necessary for Phase 1.

**7. Product decisions and later phases**

Approved Phase 1 constraints from the v2 design and main-session decision: activation is entirely opt-in; no default candidate ordering is installed or activated; sensitive work requires explicit free-endpoint consent; the main session stays fixed; the common XDG ledger is the default for participating hosts; OpenRouter daily fallback defaults to 50 with explicit policy override and authoritative provider reconciliation; a role with both concrete `model` and `route` uses the concrete model with a shadowed-route diagnostic. Account sharing requires matching aliases, limit identities and state paths. A local ledger cannot guarantee global accuracy against external tools or other devices.

Unresolved product choices (do not block Phase 1 implementation): default preset candidate ordering, whether main-session dynamic routing is enabled later, and default free-endpoint policy for sensitive repositories.

**Phase 2 — Pi extension:** consume the same exported kernel and database format independently; register `route/<name>` virtual models; implement user/continuation/retry/direct handling, provider response hooks, footer/status UI, pin restoration and cross-host tests. No Pi-specific code or configuration changes belong in Phase 1.

**Later:** MYOS automatic model-changing retries after a proven durable retry seam, optional main-session dynamic routing, central governor service, cross-device reconciliation, budget optimization and quality-based selection. Explicit region refusal remains fail-fast throughout.

Rollback is straightforward: remove optional bindings to recover static behavior; revert the feature changes if necessary. The isolated routing ledger is never required by unconfigured profiles.