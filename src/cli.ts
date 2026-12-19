#!/usr/bin/env -S node --disable-warning=ExperimentalWarning
/**
 * MYOS CLI entry. Startup must make no network requests (`--version` under 200ms).
 * Exit codes (spec/cli.md §3): 0 ok / 1 check failed / 2 usage / 3 environment / 4 budget / 5 invalid input
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import type { DelegateRequest, DelegateRuntime } from './harness/delegate.ts';
import type { TaskProgress, ToolStateUpdate } from './harness/stream.ts';
import type { BackgroundJobInfo, BackgroundNotice } from './harness/background.ts';
import type { GoalAfterRoundResult, GoalBackgroundWakeOutcome, GoalCommandOutcome, GoalNextRoundResult, GoalResumeOutcome, GoalRoundOutcome, GoalRoundTicket } from './harness/goal.ts';

const here = dirname(fileURLToPath(import.meta.url));

export function version(): string {
  return (JSON.parse(readFileSync(join(here, '..', 'package.json'), 'utf8')) as { version: string }).version;
}

/** Resolve the profile against the package root, so the working directory does not matter */
export function defaultProfilePath(): string {
  return join(here, '..', 'profiles', 'default.yaml');
}

function resolveTierName(profile: { tiers: Record<string, { provider: string; model: string } | null> }, tier: string) {
  return profile.tiers[tier] ?? undefined;
}

/**
 * Production delegate runtime for the interactive CLI session (exported for
 * tests so the shipped roleless/structured validation can be exercised
 * directly). Host modules are injected to keep CLI startup lazy; the
 * interactive entry passes the dynamically imported delegate/routing modules.
 */
export function createProductionDelegateRuntime(args: {
  profile: any;
  models: any;
  cwd: string;
  tierDefaults: Record<string, { provider: string; model: string; thinking?: string }>;
  resolveDelegateRoute: any;
  routingMod: any;
  resolveRoutingRoute: any;
}): DelegateRuntime {
  const { profile, models, cwd } = args;
  const tierDefaults = args.tierDefaults;
  const chatProfile = () => ({ ...profile, tiers: { ...profile.tiers, weak: tierDefaults.weak, strong: tierDefaults.strong } });
  return {
    models, cwd,
    rules: undefined as string | undefined,
    resolveTier: (want: 'weak' | 'strong') => {
      const r = tierDefaults[want];
      return { provider: r.provider, modelId: r.model, thinking: (r.thinking ?? 'off') as never };
    },
    resolveRoute: (req: DelegateRequest) => args.resolveDelegateRoute(req, {
      profile: chatProfile(), originalProfile: profile, models,
      routingResolve: (name: string, thinking?: string) => args.resolveRoutingRoute(profile, name, { models, thinking, claimFirstLease: true }),
    }),
    resolveTierRoute: (want: 'weak' | 'strong') => {
      const routeName = profile.routing?.tierRoutes?.[want];
      if (!routeName) return undefined;
      const routed = args.resolveRoutingRoute(profile, routeName, { models, claimFirstLease: true });
      if (!routed.ok || !routed.decision) return { ok: false as const, error: routed.error ?? `route ${routeName} 无法解析`, configuredRoute: true };
      const d = routed.decision;
      return {
        ok: true as const, provider: (d as any).providerId ?? d.provider, modelId: d.model, thinking: d.thinking, modelName: routeName,
        viaRoute: true, decision: args.routingMod.decisionMeta(d),
      };
    },
    validateRequest: (req: DelegateRequest) => {
      // Only structured tasks carry role validation: roleless legacy
      // delegation (delegate({task:'x'})) must pass through to the tier
      // path and never be rejected for a missing role. Route resolution
      // is stubbed so no quota snapshot is read and no lease is claimed.
      const structured = Boolean((req as any).structured || (req as any).id !== undefined || (req as any).model !== undefined || (req as any).thinking !== undefined || (req as any).route !== undefined || (req as any).deliverables !== undefined || (req as any).forbidden !== undefined);
      if (!structured) return undefined;
      const r = args.resolveDelegateRoute(req, {
        profile: chatProfile(), originalProfile: profile, models,
        routingResolve: (name: string, thinking?: string) => ({
          ok: true, diagnostics: [],
          decision: { status: 'selected', route: name, offer: 'static-check', provider: 'static', account: 'static', model: 'static', thinking: thinking ?? 'off', priceFactor: 1, policyRev: 'static', candidateIndex: 0, reasons: [], warnings: [] } as any,
        }),
      });
      return r.ok ? undefined : r.error;
    },
    validateRoute: (routeName: string) => {
      try {
        const rt = args.routingMod.getRoutingRuntime(profile, { models });
        return rt.policy.routes[routeName] ? undefined : `未知 route：${routeName}`;
      } catch (e) {
        return `路由策略加载失败（${routeName}）: ${e instanceof Error ? e.message : String(e)}`;
      }
    },
    releaseRoutingLease: (decision: any) => args.routingMod.releaseFirstLeaseForDecision(profile, decision, { models }),
    withRoutingDecision: async (decision: any, fn: () => Promise<any>, ctx?: { slotKey?: string }) => {
      if (!decision.limit) return fn();
      const { getRoutingRuntime, registerRoutingBinding, unregisterRoutingBinding, runWithRoutingScope } = args.routingMod;
      const rt = getRoutingRuntime(profile, { models });
      const scopeId = ctx?.slotKey ?? `${decision.route}:${decision.offer}:${decision.policyRev}:${process.pid}:${Date.now()}`;
      const binding = {
        decision, governor: rt.governor,
        requestIdPrefix: scopeId,
        limit: decision.limit,
        scopeId,
        ...(decision.firstRequestId ? { firstRequestId: decision.firstRequestId } : {}),
      };
      registerRoutingBinding(binding);
      try { return await runWithRoutingScope(scopeId, fn); } finally { unregisterRoutingBinding(binding); }
    },
    routingPaths: {
      policyPath: profile.routing?.policyPath ?? args.routingMod.defaultPolicyPath(),
      statePath: profile.routing?.statePath ?? args.routingMod.defaultStatePath(),
    },
  } as DelegateRuntime;
}

/**
 * Fullscreen `/routes` command (exported for tests so the shipped TUI entry
 * can be exercised directly without driving a terminal). The interactive
 * routes callback below delegates here, so this is the actual TUI entry.
 */
export async function handleRoutesCommand(profile: any, name?: string): Promise<string> {
  const { explainRoutingRoute, formatRouteExplain, routeBindingLabels, formatFixedRoleExplain, resolveNamedExplain } = await import('./harness/routing.ts');
  const bindings = routeBindingLabels(profile);
  if (!name) {
    if (!bindings.length) return '未配置 route 绑定（profile.roles.*.route / roles.*.model 固定物理模型 / routing.tierRoutes 均为空）';
    return 'route 绑定：\n' + bindings.join('\n') + '\n用法：/routes <name|policy:<name>> 解释单个 route 或固定角色（裸名优先固定角色，policy: 限定策略 route）';
  }
  const target = resolveNamedExplain(profile, name, { entry: 'tui' });
  if (target.kind === 'fixed-role') {
    const fixedText = formatFixedRoleExplain(profile, target.name);
    if (fixedText) return fixedText;
  }
  if (target.kind === 'unconfigured') return '未配置 route 绑定（profile.roles.*.route / roles.*.model 固定物理模型 / routing.tierRoutes 均为空）';
  const routeName = target.name;
  const { result, policy, candidates, health } = explainRoutingRoute(profile, routeName);
  return formatRouteExplain({ route: routeName, result, policy, candidates, health, credentialsChecked: false });
}

export function home(): string {
  return process.env.MYOS_HOME ?? join(process.env.HOME ?? '.', '.myos');
}

// Match pi's applyHttpProxySettings priority without importing its runtime.
async function configureCliProxy() {
  const env = process.env;
  if (env.NODE_USE_ENV_PROXY === '0' || process.execArgv.includes('--no-use-env-proxy')) return;
  const httpEnv = env.http_proxy ?? env.HTTP_PROXY;
  const httpsEnv = env.https_proxy ?? env.HTTPS_PROXY;
  let fallback: string | undefined;
  if (httpEnv === undefined || httpsEnv === undefined) {
    try {
      const settings = JSON.parse(readFileSync(join(homedir(), '.pi', 'agent', 'settings.json'), 'utf8'));
      if (typeof settings.httpProxy === 'string') fallback = settings.httpProxy.trim();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        process.stderr.write('无法读取 pi 的 settings.json，代理仅使用环境变量。\n');
      }
    }
  }
  const http = httpEnv ?? fallback;
  const https = httpsEnv ?? fallback;
  if (!http && !https) return;
  const { EnvHttpProxyAgent, setGlobalDispatcher } = await import('undici');
  // OTLP exports bypass the proxy by default (direct connection): the proxy
  // agent serves model traffic, and a proxy blocking the trace port would
  // silently eat traces. In-process only; MYOS_OTEL_USE_PROXY=1 opts back in.
  let noProxy = env.no_proxy ?? env.NO_PROXY;
  try {
    const { loadOtelConfig, withOtelNoProxy } = await import('./telemetry/otel-config.ts');
    noProxy = withOtelNoProxy(noProxy, loadOtelConfig());
  } catch { /* proxy setup must not break because of otel config */ }
  try {
    // Match pi's transport while preserving any preloaded fetch budget guard.
    setGlobalDispatcher(new EnvHttpProxyAgent({
      httpProxy: http, httpsProxy: https, noProxy,
      allowH2: false, proxyTunnel: true, headersTimeout: 300_000, bodyTimeout: 300_000,
    }));
  } catch {
    throw new Error('代理配置不可用，请检查 HTTP_PROXY、HTTPS_PROXY 和 pi 的 httpProxy，或升级 Node。');
  }
}

export const DEFAULT_TURN_TIMEOUT_MS = 600_000;

/** Node's setTimeout limit: above this it overflows to 1ms (an instant timeout). */
export const MAX_TURN_TIMEOUT_MS = 2_147_483_647;

/**
 * Legal explicit per-turn timeout, or undefined when unset, blank,
 * non-numeric, non-positive, below 1ms after flooring (e.g. 0.5) or
 * above Node's timer limit. Such values are illegal, not explicit:
 * they fall back instead of becoming an instant timeout. Explicitness
 * matters for goals: a goal without a legal explicit value uses its
 * remaining total time.
 */
export function explicitTurnTimeoutMs(env: NodeJS.ProcessEnv = process.env): number | undefined {
  const raw = env.MYOS_TURN_TIMEOUT_MS;
  if (raw == null || !raw.trim()) return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n)) return undefined;
  const floored = Math.floor(n);
  return floored >= 1 && floored <= MAX_TURN_TIMEOUT_MS ? floored : undefined;
}

/**
 * Single source for the per-turn timeout: /settings shows exactly what
 * ask() enforces. Unset, blank, non-numeric or non-positive values fall
 * back to the default instead of becoming NaN/0 (an instant timeout).
 */
export function turnTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  return explicitTurnTimeoutMs(env) ?? DEFAULT_TURN_TIMEOUT_MS;
}

/**
 * Goal round timeout: without a legal explicit MYOS_TURN_TIMEOUT_MS the
 * round may use the goal's remaining total time (a 60-minute goal is not
 * cut at the ordinary per-turn default), while a legal explicit value
 * still caps the round. The result is always at least 1ms and finite, so
 * timeout and abort stay effective instead of becoming unbounded.
 */
export function goalTurnTimeoutMs(env: NodeJS.ProcessEnv, remainingMs: number): number {
  const remaining = Math.max(1, Math.floor(remainingMs) || 1);
  const explicit = explicitTurnTimeoutMs(env);
  return explicit !== undefined ? Math.min(explicit, remaining) : remaining;
}

/** Recovery gate error from openSession: unfinished work was not resumed. */
function isRecoveryBlocked(e: unknown): boolean {
  return !!e && typeof e === 'object' && (e as { name?: unknown }).name === 'RecoveryBlockedError' && !!(e as { report?: unknown }).report;
}

/** Print a blocked recovery with the affected sessions; nothing was resumed. */
async function printRecoveryBlocked(e: unknown): Promise<void> {
  const err = e as { message?: string; report?: any };
  let text = String(err?.message ?? e);
  try {
    const { formatRecoveryReport } = await import('./harness/session.ts');
    if (err?.report) text += '\n' + formatRecoveryReport(err.report);
  } catch { /* the message alone is enough */ }
  process.stderr.write(text + '\n未续跑任何未完成任务，也未放弃；请重新运行 myos 并明确选择继续或放弃。\n');
}

/**
 * Interactive recovery prompt, shown before the TUI starts (terminal still in
 * normal mode). Anything but an explicit continue/abandon answer cancels, and
 * a cancel blocks: the store is never opened for writing in that case.
 */
export async function confirmRecoveryPrompt(
  report: any,
  input: NodeJS.ReadableStream = process.stdin,
  output: NodeJS.WritableStream = process.stderr,
): Promise<{ action: 'continue' | 'abandon' | 'cancel' }> {
  const { formatRecoveryReport } = await import('./harness/session.ts');
  output.write(formatRecoveryReport(report) + '\n');
  const { createInterface } = await import('node:readline');
  const rl = createInterface({ input, output });
  try {
    const answer = await new Promise<string>((resolve) => {
      let settled = false;
      const done = (v: string) => { if (!settled) { settled = true; resolve(v); } };
      rl.on('close', () => done('cancel'));
      rl.question('输入 continue 继续 / abandon 放弃 / cancel 取消（默认）: ', (line) => done(line));
    });
    const v = answer.trim().toLowerCase();
    if (v === 'continue' || v === '继续') return { action: 'continue' };
    if (v === 'abandon' || v === '放弃') return { action: 'abandon' };
    return { action: 'cancel' };
  } finally {
    try { rl.close(); } catch { /* already closed */ }
  }
}

/**
 * Bind interactive recovery confirmation to openSession's own fresh report.
 * The prompt and the re-check therefore compare the exact same fingerprint:
 * a goal or quota change while the user is answering invalidates the decision.
 */
export function attachInteractiveRecovery<T extends object>(
  options: T & { confirmRecovery?: (report: any) => Promise<any> },
  interactiveTTY: boolean,
  confirm: (report: any) => Promise<{ action: 'continue' | 'abandon' | 'cancel' }> = confirmRecoveryPrompt,
): T & { confirmRecovery?: (report: any) => Promise<any> } {
  if (interactiveTTY) options.confirmRecovery = (report) => confirm(report);
  return options;
}

/** Session start mode for interactive runs. */
export type SessionStart = { mode: 'new' } | { mode: 'continue' } | { mode: 'resume'; id: string } | { error: string };

/**
 * Parse interactive session flags. Default (and --new) starts fresh;
 * -c/--continue resumes the current session; --resume resumes by id.
 * Missing values and conflicting combinations are usage errors.
 */
export function parseSessionStart(rest: string[]): SessionStart {
  const hasNew = rest.includes('--new');
  const hasContinue = rest.includes('-c') || rest.includes('--continue');
  const hasResume = rest.includes('--resume');
  if (hasResume) {
    const value = rest[rest.indexOf('--resume') + 1];
    if (value === undefined || value.startsWith('-')) {
      return { error: '--resume 需要会话 id' };
    }
  }
  const selected = [hasNew, hasContinue, hasResume].filter(Boolean).length;
  if (selected > 1) return { error: '--new、-c/--continue、--resume 不能混用' };
  if (hasResume) return { mode: 'resume', id: rest[rest.indexOf('--resume') + 1]! };
  if (hasContinue) return { mode: 'continue' };
  return { mode: 'new' };
}

/** git branch of the current directory (footer line 1); empty when unavailable, never an error */
export function branchName(cwd: string): string | undefined {
  try {
    const out = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd, encoding: 'utf8', timeout: 1500, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    return out && out !== 'HEAD' ? out : undefined;
  } catch {
    return undefined;
  }
}

function usage(out: NodeJS.WritableStream = process.stderr): void {
  out.write(`用法:
  myos --help, -h
  myos --version
  myos check <recipe.yaml>
  myos run <recipe.yaml> [--input <json>] [--home <dir>]
  myos show <run_id> [--home <dir>]
  myos ls                        列出各项目的最近一次会话
  myos note \"<一句话>\"              记一条判断（绑定到最近一次运行）
  myos feedback                  看已记下的判断
  myos state [--write]           查看 / 更新 STATE.md 的机器段
  myos coverage [--days N]       覆盖率（MYOS 活跃时长 / 总活跃时长）
  myos otel check                发一个探针 trace 并打印 traceId（验证观测是否真的通）
  myos otel status               只看是否已配置（不打印密钥）
  myos route explain <name|policy:<name>> [--at <ISO>] [--profile <path>]  只读解释 route 或固定角色选择（裸名优先固定角色，policy: 限定策略 route）
  myos chat "<message>" [--driver pi-cli] [--dir <path>] [--tools a,b] [--home <dir>]
  myos [-c | --continue]       继续当前会话；默认每次打开都是新会话（显式 --new 同理）
  myos --resume <id>           恢复某个会话（id 或唯一前缀）
  代理：优先使用 HTTP_PROXY/HTTPS_PROXY，未设置时读取 pi 的 httpProxy，支持 NO_PROXY
`);
}

async function otelCommand(sub: string | undefined): Promise<number> {
  const tel = await import('./telemetry/otlp.ts');
  const oc = await import('./telemetry/otel-config.ts');
  if (sub === 'status') {
    const source = oc.otelConfigSource();
    const cfg = oc.loadOtelConfig();
    if (!cfg) { process.stdout.write(`未配置上报（默认关闭，不导出）。设置环境变量 OTEL_EXPORTER_OTLP_TRACES_ENDPOINT / _HEADERS，或写入 ${oc.otelConfigFilePath() ?? 'otel.env'}（KEY=VALUE，chmod 600）后运行。\n`); return 0; }
    const problem = tel.configProblem(cfg);
    const sourceLabel = source === 'env' ? '环境变量'
      : source === 'file' ? `文件 ${oc.otelConfigFilePath() ?? 'otel.env'}` : '未知';
    process.stdout.write(`已配置（来源：${sourceLabel}）\n` +
      `  服务名: ${cfg.serviceName}\n  发送正文: ${cfg.sendContent ? '开' : '关（默认）'}\n` +
      (problem ? `  配置问题: ${problem}\n` : '  配置自检: 通过\n'));
    return problem ? 3 : 0;
  }
  if (sub !== 'check') { process.stderr.write('用法：myos otel check|status\n'); return 2; }
  const cfg = oc.loadOtelConfig();
  if (!cfg) {
    process.stderr.write('没有 OTEL 配置（导出已关闭）。需要：\n' +
      '  OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=https://<host>/v1/traces\n' +
      '  OTEL_EXPORTER_OTLP_TRACES_HEADERS="x-tls-otel-tracetopic=…,x-tls-otel-apikey=…,x-tls-otel-region=…"\n' +
      `  或写入 ${oc.otelConfigFilePath() ?? 'otel.env'}（仅这两行，chmod 600）\n`);
    return 3;
  }
  const problem = tel.configProblem(cfg);
  if (problem) { process.stderr.write(`配置有问题：${problem}\n`); return 3; }
  // Send a minimal trace: only finding the traceId in the panel counts as working
  const runId = `r-otel${Date.now().toString(36).slice(-4)}`;
  const now = new Date().toISOString();
  const events: any[] = [
    { seq: 1, ts: now, type: 'run.started', run_id: runId, correlation_id: 'c-probe', payload: { via: 'otel-check', model: 'probe/probe' } },
    { seq: 2, ts: now, type: 'run.finished', run_id: runId, correlation_id: 'c-probe', payload: { status: 'ok' } },
  ];
  const r = await tel.exportTraces(events, cfg);
  const traceId = tel.traceIdOf(runId);
  if (!r.ok) { process.stderr.write(`失败：${r.error}\n`); return 1; }
  process.stdout.write(`已发送。\n  traceId: ${traceId}\n  run: ${runId}\n  服务名: ${cfg.serviceName}\n` +
    `  证书校验: 开（系统信任链）\n  发送正文: ${cfg.sendContent ? '开' : '关（默认，只发长度与 id）'}\n` +
    `去面板按 traceId 搜索；搜不到说明后端没真正存下，不能算通。\n`);
  return 0;
}

export async function main(argv: string[]): Promise<number> {
  let [cmd, ...rest] = argv.slice(2);
  const flag = (n: string) => { const i = rest.indexOf(n); return i >= 0 ? rest[i + 1] : undefined; };

  if (cmd === '--version' || cmd === '-v') { process.stdout.write(version() + '\n'); return 0; }
  if (cmd === '--help' || cmd === '-h') { usage(process.stdout); return 0; }
  if (isEntrypoint() && (!cmd || cmd.startsWith('-') || ['chat', 'run', 'otel'].includes(cmd))) {
    await configureCliProxy();
  }
  const [{ parseRecipe }, { ValidationError }, { EventStore }, { runRecipe }, { runDriver }] = await Promise.all([
    import('./core/parse.ts'), import('./core/schema.ts'), import('./store/events.ts'),
    import('./runtime/run.ts'), import('./agent/session.ts'),
  ]);

  // `myos --plain` / `myos --tier strong`: no subcommand but flags -> interactive mode
  if (cmd && cmd.startsWith('-')) { rest = [cmd, ...rest]; cmd = ''; }

  if (cmd === 'check') {
    const file = rest[0];
    if (!file) { usage(); return 2; }
    try {
      const r = parseRecipe(readFileSync(resolve(file), 'utf8'), file);
      process.stdout.write(`OK ${r.id}: ${r.nodes.length} 节点, ${r.state.length} 字段\n`);
      return 0;
    } catch (e) {
      if (e instanceof ValidationError) { process.stderr.write(e.message + '\n'); return 5; }
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') { process.stderr.write(`找不到文件: ${file}\n`); return 3; }
      throw e;
    }
  }

  if (cmd === 'run') {
    const file = rest[0];
    if (!file) { usage(); return 2; }
    const recipe = parseRecipe(readFileSync(resolve(file), 'utf8'), file);
    const input = flag('--input') ? JSON.parse(readFileSync(resolve(flag('--input')!), 'utf8')) : {};

    // Register the agent node implementation (`agent.session@1`) and provide its runtime context.
    // Without it every agent node in a recipe fails with missing_impl — that was review #7.
    const [{ loadProfile }, { buildModels, explainUnavailable }, homeMod] = await Promise.all([
      import('./harness/profile.ts'), import('./harness/models.ts'), import('./harness/home.ts'),
    ]);
    await import('./runtime/agent-impl.ts');
    const profile = loadProfile(defaultProfilePath());
    const models = buildModels(profile);
    const cwd = flag('--dir') ?? process.cwd();
    // Default to the project home, matching `myos ls` / `myos show` (otherwise listed but unopenable)
    const runHome = flag('--home') ?? homeMod.projectHome(cwd);
    const store = new EventStore(runHome);
    const runtime = { models, profile, home: runHome, cwd };
    const usedAgent = recipe.nodes.some((n) => n.uses.startsWith('agent.'));
    if (usedAgent) {
      const missing = recipe.nodes
        .filter((n) => n.uses.startsWith('agent.'))
        .map((n) => resolveTierName(profile, String(n.tier ?? recipe.harness.tier ?? 'weak')))
        .filter((ref) => ref && !models.getModel(ref.provider, ref.model));
      if (missing.length) {
        const why = explainUnavailable(models, missing[0]!.provider) ?? '未注册';
        process.stderr.write(`recipe 需要模型 ${missing[0]!.provider}/${missing[0]!.model}，但不可用：${why}\n`);
        return 3;
      }
    }
    const r = await runRecipe(recipe, input, store, { runtime });
    process.stdout.write(`${r.run_id} ${r.status}\n`);
    return r.status === 'ok' ? 0 : 1;
  }

  if (cmd === 'chat') {
    const message = rest[0];
    if (!message) { usage(); return 2; }
    const driverName = flag('--driver');

    // Default: MYOS's own harness (the main line); --driver drives an external agent (control arm)
    // Text after the last tool block: the only segment the committed answer
    // may be reconciled against, never the whole turn (see plain.ts).
    let streamed = '';
    if (!driverName) {
      // Lazy load: the harness pulls in all of pi-durable / pi-ai; a static import takes --version from 20ms to 260ms
      const [{ runInHarness }, { loadProfile }, { buildModels, explainUnavailable }, { OpenVikingMemory }, home] = await Promise.all([
        import('./harness/run.ts'), import('./harness/profile.ts'),
        import('./harness/models.ts'), import('./harness/memory.ts'), import('./harness/home.ts'),
      ]);
      const cwd = flag('--dir') ?? process.cwd();
      const projHome = flag('--home') ?? home.projectHome(cwd);
      if (rest.includes('--new')) home.bumpSession(projHome);
      const profile = loadProfile(flag('--profile') ?? defaultProfilePath());
      const tier = (flag('--tier') ?? 'weak') as 'weak' | 'strong' | 'local';
      const modelsChat = buildModels(profile);
      const { effectiveTiers } = await import('./harness/tiers.ts');
      const ref = effectiveTiers(home.baseDir(), profile, modelsChat)[tier];
      if (!ref) { process.stderr.write('tier ' + tier + ' 未配置模型\n'); return 3; }
      if (!modelsChat.getModel(ref.provider, ref.model)) {
        const why = explainUnavailable(modelsChat, ref.provider) ?? '未注册';
        process.stderr.write(`tier ${tier} 不可用（${ref.provider}）：${why}\n`);
        return 3;
      }
      const abortCtl = new AbortController();
      const onSigint = () => {
        process.stderr.write('\n[中断] 正在收尾……\n');
        abortCtl.abort();
      };
      process.on('SIGINT', onSigint);

      // One-shot chat is non-interactive: unfinished work blocks openSession, so
      // a cancelled/unconfirmed recovery makes zero upstream requests here.
      let r;
      try {
        r = await runInHarness({
          signal: abortCtl.signal,
          home: projHome,
          cwd,
          input: message,
          model: { provider: ref.provider, modelId: ref.model },
          thinkingLevel: ref.thinking,
          models: modelsChat,
          timeoutMs: turnTimeoutMs(),
          // Memory is on for chat; --no-memory turns it off (mandatory for controlled comparisons)
          memory: rest.includes('--no-memory') ? undefined : new OpenVikingMemory(),
          onProgress: (p) => {
            if (p.kind === 'text') { streamed += p.text; process.stdout.write(p.text); }
            else if (p.kind === 'tool') { streamed = ''; if (p.progress) process.stdout.write(p.progressAppends ? p.progress : `\n${p.progress}\n`); process.stdout.write(`\n[tool] ${p.name}\n`); }
            else if (p.kind === 'toolResult' && p.isError) {
              // A late failure (transcript rescan, after the final text) is
              // visible and starts a fresh text segment, as in plain mode.
              streamed = '';
              process.stdout.write(`\n[tool] ${p.name} failed\n`);
            }
          },
        });
      } catch (e) {
        if (isRecoveryBlocked(e)) { await printRecoveryBlocked(e); return 3; }
        throw e;
      }
      // Watch deltas are throttled and may lag behind the committed answer:
      // append only what the trailing segment still owes, never reprint.
      // Late tool results arrive after the final text, so reconciling
      // against the whole turn would split the answer across the tool.
      const { finalTextToAppend } = await import('./tui/interaction.ts');
      const suffix = finalTextToAppend(r.answer, streamed);
      if (suffix) process.stdout.write((streamed && !r.answer.startsWith(streamed) && r.answer !== streamed ? '\n' : '') + suffix);
      process.stdout.write(`\n${r.run_id} ${r.status}\n`);
      return r.status === 'ok' ? 0 : 1;
    }

    const r = await runDriver({
      cwd: flag('--dir') ?? process.cwd(),
      home: flag('--home') ?? home(),
      message,
      tools: flag('--tools'),
      model: flag('--model'),
      extraArgs: rest.includes('--offline') ? ['--offline'] : [],
      timeoutMs: Number(flag('--timeout') ?? 10 * 60 * 1000),
    });
    process.stdout.write(`${r.run_id} exit=${r.exitCode}\n`);
    if (r.exitCode !== 0 && r.stderr) process.stderr.write(r.stderr.slice(-800) + '\n');
    return r.exitCode === 0 ? 0 : 1;
  }

  if (cmd === 'otel') {
    return otelCommand(rest[0]);
  }

  if (cmd === 'coverage') {
    const [{ baseDir }, cov, src] = await Promise.all([
      import('./harness/home.ts'), import('./eval/coverage.ts'), import('./eval/sources.ts'),
    ]);
    const days = Number(flag('--days') ?? 7);
    const since = Date.now() - days * 86_400_000;
    const myos = src.myosIntervals(baseDir()).filter((i) => i.end >= since);
    const ext = [
      ...src.sessionDirsIntervals(src.piSessionDirs(), since),
      ...src.sessionDirsIntervals(src.claudeSessionDirs(), since),
    ];
    process.stdout.write(cov.formatCoverage(cov.computeCoverage(myos, ext)) + '\n');
    return 0;
  }

  if (cmd === 'note') {
    const text = rest.filter((x) => !x.startsWith('--')).join(' ').trim();
    if (!text) { process.stderr.write('用法：myos note "这里少了分页"\n'); return 2; }
    const [{ projectHome }, { addNote }] = await Promise.all([
      import('./harness/home.ts'), import('./harness/feedback.ts'),
    ]);
    const cwd = flag('--dir') ?? process.cwd();
    const r = addNote({ home: flag('--home') ?? projectHome(cwd), text, runId: flag('--run'), excerpt: flag('--excerpt') });
    process.stdout.write(`已记下 → ${r.runId}\n`);
    return 0;
  }

  if (cmd === 'feedback') {
    const [{ projectHome }, { readFeedback }] = await Promise.all([
      import('./harness/home.ts'), import('./harness/feedback.ts'),
    ]);
    const cwd = flag('--dir') ?? process.cwd();
    const rows = readFeedback(flag('--home') ?? projectHome(cwd), Number(flag('--limit') ?? 20));
    if (!rows.length) { process.stdout.write('还没有记过判断\n'); return 0; }
    for (const r of rows) process.stdout.write(`${r.ts.slice(0, 16)}  ${r.run_id}  [${r.status}]  ${r.text}\n`);
    return 0;
  }

  if (cmd === 'state') {
    const [{ projectHome }, st, gen] = await Promise.all([
      import('./harness/home.ts'), import('./harness/state.ts'), import('./harness/stategen.ts'),
    ]);
    const cwd = flag('--dir') ?? process.cwd();
    const home = flag('--home') ?? projectHome(cwd);
    const body = gen.renderAutoBlock(home, Number(flag('--limit') ?? 5));
    if (rest.includes('--write')) {
      st.writeAutoBlock(join(cwd, 'STATE.md'), body);
      process.stdout.write(`已更新 ${join(cwd, 'STATE.md')} 的机器段\n`);
    } else {
      process.stdout.write(body + '\n');
    }
    const s = st.readState(cwd);
    if (s?.overLimit) {
      process.stderr.write(`STATE.md 有 ${s.lines} 行，超过上限 ${st.MAX_LINES} 行——请压缩或删掉久远历史\n`);
      return 1;
    }
    return 0;
  }

  if (cmd === 'ls') {
    const { listProjects } = await import('./harness/home.ts');
    const rows = listProjects();
    if (!rows.length) { process.stdout.write('还没有任何项目会话\n'); return 0; }
    for (const r of rows) {
      process.stdout.write(`${r.slug}\n  runs=${r.runs}  last=${r.lastRun?.ts ?? '-'}  ${r.lastRun?.status ?? '-'}  ${r.lastRun?.input ?? ''}\n`);
    }
    return 0;
  }

  if (cmd === 'show') {
    const id = rest[0];
    if (!id) { usage(); return 2; }
    const homeMod = await import('./harness/home.ts');
    const cwd = flag('--dir') ?? process.cwd();
    // Default to the current project: every run `myos ls` lists lives under a project directory,
    // so a global ~/.myos lists runs that cannot be opened (review #9). Fall back to every project.
    const h = homeMod.locateRun(id, { home: flag('--home') ?? homeMod.projectHome(cwd), cwd });
    if (!h) { process.stderr.write(`没有这个 run: ${id}\n`); return 3; }
    const events = new EventStore(h).readRun(id);
    if (flag('--home') === undefined) process.stderr.write(`${h}\n`);
    for (const e of events) {
      process.stdout.write(`${String(e.seq).padStart(4, '0')} ${e.type.padEnd(18)} ${e.node_id ?? ''}\n`);
    }
    return 0;
  }

  if (cmd === 'route') {
    const sub = rest[0];
    const name = rest[1];
    if (sub !== 'explain' || !name || name.startsWith('-')) { process.stderr.write('用法：myos route explain <name|policy:<name>> [--at <ISO>]\n'); return 2; }
    const atRaw = flag('--at');
    const at = atRaw ? new Date(atRaw) : new Date();
    if (atRaw && Number.isNaN(at.getTime())) { process.stderr.write(`--at 不是有效的 ISO 时间：${atRaw}\n`); return 5; }
    try {
      const [{ loadProfile }, { explainRoutingRoute, formatRouteExplain, formatFixedRoleExplain, resolveNamedExplain }] = await Promise.all([
        import('./harness/profile.ts'), import('./harness/routing.ts'),
      ]);
      const profile = loadProfile(flag('--profile') ?? defaultProfilePath());
      // Shared named query with TUI (see resolveNamedExplain): an explicit
      // policy:<name> query always reaches the read-only policy explain, a
      // bare name prefers a fixed role first, and an ordinary bare name with
      // no explicit binding keeps the old unconfigured exit.
      const target = resolveNamedExplain(profile, name, { entry: 'cli' });
      if (target.kind === 'fixed-role') {
        const fixedText = formatFixedRoleExplain(profile, target.name);
        if (fixedText) {
          process.stdout.write(fixedText + '\n');
          return 0;
        }
      }
      const routeName = target.name;
      if (target.kind === 'unconfigured') {
        process.stdout.write(`route ${routeName}：未配置路由绑定（profile 没有 roles.*.route / roles.*.model 固定物理模型 / tierRoutes / routing.policyPath）\n`);
        return 3;
      }
      const { result, policy, candidates, health } = explainRoutingRoute(profile, routeName, { at });
      process.stdout.write(formatRouteExplain({ route: routeName, result, policy, at, candidates, health, credentialsChecked: false }) + '\n');
      return result.ok ? 0 : 1;
    } catch (e) {
      process.stderr.write(`route explain 失败：${e instanceof Error ? e.message : String(e)}\n`);
      return 3;
    }
  }

  if (!cmd) {
    const [{ startChatTui }, { openSession }, profileMod, { buildModels, explainUnavailable }, { OpenVikingMemory }, homeMod, { getSupportedThinkingLevels, clampThinkingLevel }, { modelLabel }, { resolveDelegateRoute }, routingMod, { resolveRoutingRoute }] = await Promise.all([
      import('./tui/chat.ts'), import('./harness/session.ts'), import('./harness/profile.ts'),
      import('./harness/models.ts'), import('./harness/memory.ts'), import('./harness/home.ts'),
      import('@earendil-works/pi-ai'), import('./tui/interaction.ts'), import('./harness/delegate.ts'),
      import('./harness/routing.ts'), import('./harness/routing.ts'),
    ]);
    const profile = profileMod.loadProfile(flag('--profile') ?? defaultProfilePath());
    // User-level tier overrides (~/.myos/tiers.yaml). Test isolation comes from
    // an isolated HOME/MYOS_HOME, not from the --profile flag. Only registered
    // model names are accepted — never URLs or secrets.
    const tier = (flag('--tier') ?? 'weak') as 'weak' | 'strong' | 'local';
    const ref = profile.tiers[tier];
    if (!ref) { process.stderr.write(`tier ${tier} 未配置模型\n`); return 3; }
    const cwd = flag('--dir') ?? process.cwd();
    const projHome = flag('--home') ?? homeMod.projectHome(cwd);
    // Default opens a fresh session and never inherits the previous model tier;
    // -c/--continue resumes the current one, --resume resumes by id, --new is explicit fresh.
    const start = parseSessionStart(rest);
    if ('error' in start) { process.stderr.write(start.error + '\n'); return 2; }
    let startId: string;
    if (start.mode === 'resume') {
      const hit = homeMod.resolveSession(projHome, start.id);
      if (hit.ambiguous) {
        process.stderr.write(`有多个会话匹配 ${start.id}：${hit.ambiguous.join(', ')}\n`);
        return 2;
      }
      if (!hit.id) {
        process.stderr.write(`没有会话 ${start.id}（现有：${homeMod.listSessions(projHome).join(', ') || '无'}）\n`);
        return 3;
      }
      startId = hit.id;
    } else if (start.mode === 'continue') {
      const current = homeMod.currentSession(projHome);
      if (!current) {
        process.stderr.write('没有可继续的会话\n');
        return 3;
      }
      startId = current;
    } else {
      startId = homeMod.newSessionId();
    }

    const models = buildModels(profile);
    const { effectiveTiers } = await import('./harness/tiers.ts');
    const tierDefaults = effectiveTiers(homeMod.baseDir(), profile, models);
    const startup = tierDefaults[tier]!;
    if (!models.getModel(startup.provider, startup.model)) {
      const why = explainUnavailable(models, startup.provider) ?? '未注册';
      process.stderr.write(`tier ${tier} 不可用（${startup.provider}）：${why}\n`);
      return 3;
    }
    const chatProfile = () => ({ ...profile, tiers: {
      ...profile.tiers,
      weak: tierDefaults.weak, strong: tierDefaults.strong,
    } });
    // Delegate runtime: weak by default, children inherit the project rules, no memory recall
    const delegateRuntime = () => createProductionDelegateRuntime({
      profile, models, cwd, tierDefaults: tierDefaults as any, resolveDelegateRoute, routingMod, resolveRoutingRoute,
    });
    const sessionOptions: Parameters<typeof openSession>[0] = {
      home: projHome, cwd, models,
      id: startId,
      approve: rest.includes('--approve'), noApprove: rest.includes('--no-approve'),
      // A brand-new conversation starts from the tier defaults (overrides applied).
      model: tier === 'weak' || tier === 'strong'
        ? { provider: tierDefaults[tier].provider, modelId: tierDefaults[tier].model }
        : { provider: ref.provider, modelId: ref.model },
      thinkingLevel: tier === 'weak' || tier === 'strong' ? (tierDefaults[tier].thinking as never) : ref.thinking,
      // The delegate tool needs a live session; openSession installs the
      // session-owned run implementation before resume, and this closure
      // always supplies the tier runtime, so a resumed delegate call finds
      // both before the returned session object exists.
      policy: { delegate: () => ({ run: (reqs: DelegateRequest[], rt: DelegateRuntime, context?: any, toolApi?: any) => session.delegate(reqs, rt, context, toolApi), rt: delegateRuntime() }) },
    };
    // Recovery is checked before any writable open: unfinished work needs an
    // explicit continue/abandon on an interactive terminal, and blocks
    // otherwise. Pipes and one-shot runs keep zero-request behavior. The
    // prompt runs inside openSession's own report so the confirmation is bound
    // to the exact fingerprint the user saw; a goal/quota change while the
    // prompt is open is caught by openSession's re-check.
    const interactiveTTY = Boolean(process.stdin.isTTY) && Boolean(process.stdout.isTTY);
    attachInteractiveRecovery(sessionOptions, interactiveTTY);
    // When the startup prompt chose to load, reopening must carry approve (the original flag is only a flag)
    let approved = rest.includes('--approve');
    // Reopen inside the TUI must never prompt: it blocks instead of asking mid-screen.
    const approvedOptions = { ...sessionOptions, confirmRecovery: undefined, get approve() { return approved; } };
    let session: Awaited<ReturnType<typeof openSession>>;
    try {
      session = await openSession(sessionOptions);
    } catch (e) {
      if (isRecoveryBlocked(e)) { await printRecoveryBlocked(e); return 3; }
      throw e;
    }
    // Only a successful open marks the session current; failures leave it untouched.
    homeMod.setCurrentSession(projHome, session.id);
    const memory = rest.includes('--no-memory') ? undefined : new OpenVikingMemory();
    // Prompt templates and skills: files are the truth, read once at startup (/reload runs this again)
    const { loadTemplates, parseArgs, expandTemplate } = await import('./harness/templates.ts');
    const { discoverSkills } = await import('./harness/skills.ts');
    // Project-level templates depend on the trust decision computed further below
    let templates: Awaited<ReturnType<typeof loadTemplates>> = [];
    let first = true;

    // The UI replays the new history and refreshes the footer after a session switch
    let onSessionSwitched: (() => void) | undefined;
    // fresh: a genuinely new session takes the CURRENT tier defaults; resume/reload keep durable settings.
    const reopen = async (id: string, fresh = false) => {
      const { model, thinkingLevel } = fresh ? { model: undefined, thinkingLevel: undefined } : await session.settings();
      const defaults = tierDefaults[tier] ?? { provider: ref.provider, model: ref.model, thinking: ref.thinking };
      await session.close();
      session = await openSession({ ...approvedOptions, id, model: model ?? { provider: defaults.provider, modelId: defaults.model }, thinkingLevel: thinkingLevel ?? (defaults.thinking as never) });
      // Only a successful switch updates the current-session id.
      homeMod.setCurrentSession(projHome, id);
      first = true;   // first = true;   // a new session recalls memory once
      onSessionSwitched?.();
    };

    // No-arg /thinking opens the interactive selector: hand the levels to the TUI.
    const thinkingOptions = async () => {
      const { model, thinkingLevel } = await session.settings();
      const active = model && models.getModel(model.provider, model.modelId);
      if (!active) return null;
      return { current: thinkingLevel, levels: getSupportedThinkingLevels(active) };
    };

    const showThinking = async (requested?: string) => {
      const { model, thinkingLevel } = await session.settings();
      const active = model && models.getModel(model.provider, model.modelId);
      if (!active) return '当前模型不可用';
      const levels = getSupportedThinkingLevels(active);
      const available = `可用档位：${levels.join(' / ')}`;
      if (!requested) return `当前思考档位：${thinkingLevel}\n${available}`;
      const level = levels.find((candidate) => candidate === requested.toLowerCase());
      if (!level) return `不支持的思考档位：${requested}\n${available}`;
      await session.configure({ thinkingLevel: level });
      return `思考档位已设为 ${level}`;
    };

    let refreshSessionFooter = async () => {};
    // /settings editing: show current tiers, validate + persist a choice.
    const tierList = async () => {
      const { readTierDefaults } = await import('./harness/tiers.ts');
      const ov = readTierDefaults(homeMod.baseDir());
      // Show the effective defaults (tier overrides applied), not the
      // raw profile: the picker must start from what new sessions use.
      return (['weak', 'strong'] as const).map((t) => {
        const r = tierDefaults[t];
        return { tier: t, provider: r.provider, model: r.model, thinking: r.thinking ?? 'off', overridden: !!ov[t] };
      });
    };
    const thinkingLevelsFor = async (modelName: string) => {
      const resolved = profileMod.resolveModelName(profile, modelName);
      if (!resolved) return [] as string[];
      const active = models.getModel(resolved.ref.provider, resolved.ref.model);
      return active ? getSupportedThinkingLevels(active) : [] as string[];
    };
    const saveTier = async (t: 'weak' | 'strong', modelName: string, thinking: string) => {
      const resolved = profileMod.resolveModelName(profile, modelName);
      if (!resolved) return `未知模型：${modelName}`;
      const active = models.getModel(resolved.ref.provider, resolved.ref.model);
      if (!active) return `模型不可用：${resolved.ref.provider}/${resolved.ref.model}`;
      const levels = getSupportedThinkingLevels(active);
      const level = levels.find((l) => l === thinking.toLowerCase());
      if (!level) return `该模型不支持思考档位：${thinking}（可用：${levels.join(' / ') || '无'}）`;
      const { readTierDefaults, writeTierDefaults } = await import('./harness/tiers.ts');
      const prev = readTierDefaults(homeMod.baseDir());
      writeTierDefaults(homeMod.baseDir(), { ...prev, [t]: { model: modelName, thinking: level } });
      tierDefaults[t] = { ...resolved.ref, thinking: level };
      return `已保存：${t} = ${resolved.ref.provider}/${resolved.ref.model} · ${level}（新会话与新委派生效，当前会话不变）`;
    };

    const sessionCtx = {
      tierList,
      thinkingLevelsFor,
      saveTier,
      goal: (args: string): Promise<GoalCommandOutcome> => session.goalCommand(args),
      goalNextRound: (): Promise<GoalNextRoundResult> => session.goalNextRound(),
      goalAfterRound: (ticket: GoalRoundTicket, outcome: GoalRoundOutcome): Promise<GoalAfterRoundResult> => session.goalAfterRound(ticket, outcome),
      goalAbortRound: (ticket: GoalRoundTicket | undefined, reason: string): Promise<GoalAfterRoundResult> => session.goalAbortRound(ticket, reason),
      goalResumePending: (): Promise<GoalResumeOutcome> => session.goalResumePending(),
      goalBackgroundWake: (): Promise<GoalBackgroundWakeOutcome> => session.goalBackgroundWake(),
      background: (args: string): Promise<string> => session.backgroundCommand(args),
      backgroundNotices: (): Promise<BackgroundNotice[]> => session.backgroundNotices(),
      backgroundDelegates: (): Promise<BackgroundJobInfo[]> => session.backgroundDelegates(),
      newSession: async () => {
        // Generate only: bumpSession would mark this id current before the
        // switch succeeds, stranding `current` on a session that never opened.
        const id = homeMod.newSessionId();
        await reopen(id, true);
        return `已开新会话 ${id}`;
      },
      resume: async (query?: string) => {
        const hit = homeMod.resolveSession(projHome, String(query));
        if (hit.ambiguous) return `有多个会话匹配 ${query}：${hit.ambiguous.join(', ')}`;
        if (!hit.id) {
          const all = homeMod.listSessions(projHome);
          return `没有会话 ${query}（现有：${all.join(', ') || '无'}）`;
        }
        await reopen(hit.id);
        return `已切到会话 ${hit.id}`;
      },
      reload: async () => {
        await reopen(session.id);
        return `已重新加载（扩展与 skills 已刷新，会话 ${session.id} 保留）`;
      },
      trust: async () => {
        await trustMod.saveTrust(trust.saveDir ?? cwd, true, homeMod.baseDir());
        return `已记住：${trust.saveDir ?? cwd} 已受信任（下次启动生效）`;
      },
      thinking: showThinking,
      thinkingOptions,
      settings: async () => {
        // Read back from the live session (also after a reopen): a resumed
        // session keeps its durable model, which may differ from the profile.
        const { model, thinkingLevel } = await session.settings();
        const active = model ? models.getModel(model.provider, model.modelId) : undefined;
        return [
          '当前设置（只读；改文件后 /reload）',
          `  模型           ${model ? `${model.provider}/${model.modelId}` : '?'}`,
          `  思考档位       ${thinkingLevel}`,
          `  上下文上限     ${active?.contextWindow ?? '模型默认'}`,
          `  压缩           durable 默认（自动）`,
          `  单轮超时       ${turnTimeoutMs()} ms（Goal 无显式 MYOS_TURN_TIMEOUT_MS 时按剩余总时长）`,
          `  项目信任       ${trust.granted ? '已授权' : trust.hasProtected ? '未授权（受限）' : '无受保护资源'}`,
          `  模板           ${templates.length} 个${templates.length ? `：${templates.map((x) => x.name).join(', ')}` : ''}`,
          '  改哪里：profiles/default.yaml · ~/.myos/prompts/*.md · 环境变量 MYOS_*',
        ].join('\n');
      },
      hotkeys: async () => {
        const { getKeybindings } = await import('@earendil-works/pi-tui');
        const kb = getKeybindings();
        const rows: [string, string][] = [
          ['Enter 发送', 'Ctrl+Enter 换行（终端支持时）'],
          ['Ctrl+O 展开/收起工具输出', 'Ctrl+V 贴图'],
          ['↑/↓ 历史', 'Tab 补全'],
          ['Ctrl-C 中断当前回答，空闲时退出', 'Esc 取消选择器'],
          ['PageUp/PageDown 翻转录（全屏）', '/exit 退出 · / 命令补全 · @ 文件补全'],
        ];
        const conflicts = kb?.getConflicts?.() ?? [];
        return ['快捷键', ...rows.map(([a, b]) => `  ${a.padEnd(34)} ${b}`),
          conflicts.length ? `  冲突：${conflicts.map((c: any) => c.keybinding).join(', ')}` : ''].filter(Boolean).join('\n');
      },
      template: async (name: string, rest2: string) => {
        const tpl = templates.find((x) => x.name === name);
        if (!tpl) return undefined as any;
        return expandTemplate(tpl.body, parseArgs(rest2));
      },
      skillAsCommand: async (name: string, rest2: string) => {
        const s = discoverSkills(cwd).find((x) => x.name === name);
        if (!s) return undefined as any;
        const { readFileSync } = await import('node:fs');
        const body = readFileSync(s.path, 'utf8').replace(/^---[\s\S]*?---\n/, '');
        return `使用技能「${s.name}」：\n\n${body}\n\n${rest2}`.trim();
      },
      fork: async () => {
        const parentId = session.id;      // const parentId = session.id;      // capture it: reopening switches to the new session
        const newId = await session.forkAt();
        await reopen(newId);
        return `已从此处分叉：${newId}（父 ${parentId}）`;
      },
      clone: async () => {
        const parentId = session.id;
        const newId = await session.forkAt();
        await reopen(newId);
        return `已复制为新会话 ${newId}（来自 ${parentId}）`;
      },
      btw: async (question: string) => {
        try {
          const answer = await session.sideQuestion(question);
          return answer || '（没有回答）';
        } catch (e) {
          return `旁问失败：${(e as Error).message.slice(0, 200)}`;
        }
      },
      treeList: async () => {
        const rows = homeMod.sessionSummaries(projHome);
        const parentOf = new Map(rows.map((r) => [r.id, homeMod.findSession(projHome, r.id)?.parent]));
        const children = new Map<string | undefined, typeof rows>();
        for (const r of rows) {
          const p = parentOf.get(r.id);
          children.set(p, [...(children.get(p) ?? []), r]);
        }
        const out: { id: string; depth: number; label: string; description: string }[] = [];
        const walk = (parent: string | undefined, depth: number) => {
          for (const r of children.get(parent) ?? []) {
            out.push({
              id: r.id,
              depth,
              label: `${'  '.repeat(depth)}${parent ? '└ ' : ''}${r.id}`,
              description: `${r.firstText ?? '（空会话）'}${r.id === session.id ? ' · 当前' : ''}`,
            });
            walk(r.id, depth + 1);
          }
        };
        walk(undefined, 0);
        return out;
      },
      tree: async () => {
        const rows = homeMod.sessionSummaries(projHome);
        const byParent = new Map<string | undefined, typeof rows>();
        for (const r of rows) {
          const parent = homeMod.findSession(projHome, r.id)?.parent;
          byParent.set(parent, [...(byParent.get(parent) ?? []), r]);
        }
        const lines: string[] = [];
        const walk = (parent: string | undefined, depth: number) => {
          for (const r of byParent.get(parent) ?? []) {
            const mark = r.id === session.id ? '← 当前' : '';
            lines.push(`${'  '.repeat(depth)}${r.parent ? '└ ' : ''}${r.id}  ${r.firstText ?? '(空)'} ${mark}`);
            walk(r.id, depth + 1);
          }
        };
        walk(undefined, 0);
        return lines.length ? lines.join('\n') : '还没有会话';
      },
      name: async (want?: string) => {
        if (!want) {
          const cur = homeMod.getSessionName(projHome, session.id);
          return cur ? `会话名：${cur}` : '这个会话还没有名字（/name <名字> 设置）';
        }
        homeMod.setSessionName(projHome, session.id, want);
        await refreshSessionFooter();
        return `已命名为 ${want}`;
      },
      session: async () => {
        const { model, thinkingLevel } = await session.settings();
        const s = await session.stats();
        const pct = s.contextTokens != null && s.contextWindow ? `${Math.round((s.contextTokens / s.contextWindow) * 100)}%` : '?';
        return [
          `会话 ${session.id}${homeMod.getSessionName(projHome, session.id) ? `（${homeMod.getSessionName(projHome, session.id)}）` : ''}`,
          `模型 ${model ? `${model.provider}/${model.modelId}` : '?'} · 档位 ${thinkingLevel}`,
          `上下文 ${pct}（${s.contextTokens ?? '未知'}/${s.contextWindow}）`,
          `累计 ↑${s.input} ↓${s.output} R${s.cacheRead} W${s.cacheWrite} · $${s.cost.toFixed(4)}`,
        ].join('\n');
      },
      compact: async (instructions?: string) => {
        const r = await session.compact(instructions);
        if (r.status === 'failed') return `压缩失败：${r.error ?? '未知原因'}`;
        if (r.status === 'noop') return '当前上下文还不需要压缩（没有可总结的旧内容）';
        return `已压缩：摘要 ${r.summaryChars} 字（下一轮生效）`;
      },
      copy: async () => {
        const text = await session.lastAnswer();
        if (!text) return '还没有可复制的回答';
        const clip = (await import('@earendil-works/pi-tui')).getNativeClipboard?.();
        if (!clip) return '这个终端拿不到剪贴板';
        await (clip as any).writeText?.(text);
        return `已复制最后一条回答（${text.length} 字）`;
      },
      export: async (path?: string) => {
        const { mkdirSync, writeFileSync } = await import('node:fs');
        const dir = path ?? `${projHome}/exports`;
        mkdirSync(dir, { recursive: true });
        const target = `${dir}/${session.id}.md`;
        const items = await session.history(200);
        const body = items.map((m) => (m.role === 'user' ? `## 你\n\n${m.text}` : `${m.text}`)).join('\n\n');
        const s = await session.stats();
        writeFileSync(target, `# 会话 ${session.id}\n\n上下文 ${s.contextTokens == null ? '未知' : `${s.contextTokens} tok`} · 累计 $${s.cost.toFixed(4)}\n\n${body}\n`);
        return `已导出 ${target}`;
      },
      // Read-only: explainRoutingRoute never opens the ledger or reads credentials.
      // Delegates to handleRoutesCommand so the fullscreen entry and the
      // tested entry are the same code path.
      routes: async (name?: string) => handleRoutesCommand(profile, name),
      model: async (name?: string) => {
        if (!name) {
          const rows = profileMod.listModelNames(chatProfile()).map((x) => `  ${x.name.padEnd(16)} ${x.ref.provider}/${x.ref.model}  (${x.kind})`);
          return '可用模型：\n' + rows.join('\n') + '\n用法：/model <名字|provider/model>';
        }
        const hit = profileMod.resolveModelName(chatProfile(), name);
        if (!hit) {
          const names = profileMod.listModelNames(profile).map((x) => x.name).join(' / ');
          return `没有这个名字：${name}\n可用：${names} 或 provider/model`;
        }
        const { ref: next } = hit;
        const model = models.getModel(next.provider, next.model);
        if (!model) {
          const why = explainUnavailable(models, next.provider) ?? '未注册';
          return `模型不可用（${next.provider}/${next.model}）：${why}`;
        }
        const { thinkingLevel } = await session.settings();
        const level = clampThinkingLevel(model, thinkingLevel);
        await session.configure({ model: { provider: model.provider, modelId: model.id }, thinkingLevel: level });
        const reason = level === thinkingLevel ? '' : '（新模型不支持 ' + thinkingLevel + '，已调整）';
        return `模型已切到 ${name} · 思考档位 ${level}${reason}`;
      },
    };

    let pastedImages: { path: string; mimeType: string; data: string }[] = [];
    const askFn = async (
      text: string,
      onProgress: (d: string) => void,
      signal: AbortSignal,
      onTool?: (name: string, args?: string, callId?: string, purpose?: string, progress?: string, progressAppends?: boolean, state?: ToolStateUpdate) => void,
      onToolResult?: (name: string, text: string, isError: boolean, callId?: string) => void,
      display?: string,
      askOpts?: { runId?: string; goalRound?: boolean },
      onTask?: (task: TaskProgress) => void,
    ) => {
      // New user input takes precedence over a running goal: look here before
      // any user turn, while host-driven goal rounds (goalRound) keep it running.
      if (!askOpts?.goalRound) await session.goalOnUserInput();
      // Ordinary turns use the per-turn default (10 minutes, or a legal
      // explicit MYOS_TURN_TIMEOUT_MS). Goal rounds without a legal
      // explicit value use the goal's remaining total time, so a
      // 60-minute goal is not cut at the ordinary default; a legal
      // explicit value still caps the round, and the goal deadline
      // always bounds it. Remaining time is inherited across resumes.
      let timeoutMs = turnTimeoutMs();
      if (askOpts?.goalRound) {
        const goalState = await session.goalStatus();
        if (goalState.state === 'running') timeoutMs = goalTurnTimeoutMs(process.env, goalState.remainingMs);
      }
      // `@path` mentions: file content rides along with the prompt (pi semantics) and is recorded in events
      const { expandMentions } = await import('./harness/mentions.ts');
      // Same Photon processor as the read tool, scaled to the current model's limits
      const mention = await expandMentions(text, cwd, undefined, async (bytes, mimeType) => {
        const { imageLimits } = await import('@earendil-works/pi-durable/tools');
        const { createNodePhotonImages } = await import('@earendil-works/pi-durable/images/node');
        const { model } = await session.settings();
        const active = model ? models.getModel(model.provider, model.modelId) : undefined;
        const store = globalThis as any;
        store.__myosImages ??= createNodePhotonImages({ worker: true });
        const processor = await store.__myosImages;
        const out = await processor.prepare(bytes, mimeType, imageLimits(active));
        return out ? { data: out.data, mimeType: out.mimeType } : undefined;
      });
      if (mention.skipped.length) {
        process.stderr.write(`[提及] 跳过：${mention.skipped.map((s) => `${s.path}（${s.reason}）`).join('、')}\n`);
      }
      if (mention.images.length) {
        onProgress(`\n[图片] 已带上 ${mention.images.length} 张：${mention.images.map((i) => i.path).join('、')}\n`);
      }
      const images = [...mention.images, ...pastedImages];
      pastedImages = [];   // pastedImages = [];   // attached to one message only
      const r = await session.ask(mention.text, {
        files: mention.files,
        images,
        signal,
        displayText: display,
        ...(askOpts?.runId ? { runId: askOpts.runId } : {}),
        ...(askOpts?.goalRound && askOpts.runId ? { goalRoundId: askOpts.runId } : {}),
        // Turn timeout: same validated value /settings shows, capped by the goal deadline.
        timeoutMs,
        onProgress: (p) => {
          if (p.kind === 'text') onProgress(p.text);
          else if (p.kind === 'task') onTask?.(p);
          else if (p.kind === 'tool' || p.kind === 'toolArgs') onTool?.(p.name, (p as any).args, p.callId, (p as any).purpose, (p as any).progress, (p as any).progressAppends);
          else if (p.kind === 'toolState') onTool?.(p.name, undefined, p.callId, undefined, undefined, undefined, { status: p.status, ...(p.output !== undefined ? { output: p.output } : {}), ...(p.droppedLines !== undefined ? { droppedLines: p.droppedLines } : {}), ...(p.droppedBytes !== undefined ? { droppedBytes: p.droppedBytes } : {}) });
          else if (p.kind === 'toolResult') onToolResult?.(p.name, p.text, p.isError, p.callId);
        },
        // Memory is recalled once, at session start, and **never for uninitialized projects** (spec/memory.md §2.1)
        memory: first && initialized ? memory : undefined,
      });
      first = false;
      let error = r.error;
      if (error?.includes('/model strong')) {
        const { model } = await session.settings();
        const alt = (['strong', 'weak'] as const).find(t => {
          const m = tierDefaults[t];
          return (m.provider !== model?.provider || m.model !== model?.modelId) && models.getModel(m.provider, m.model);
        });
        error = error.replace('/model strong', alt ? '/model ' + alt : '/model');
      }
      const out = {
        ok: r.status === 'ok', text: r.answer, status: r.status, runId: r.run_id, events: r.events, usage: r.usage,
        note: r.status === 'aborted' ? `${r.run_id} 已中断` : `${r.run_id} ${r.status}${error ? `：${error}` : ''}`,
      };
      return out;
    };
    const initialized = (await import('node:fs')).existsSync((await import('node:path')).join(cwd, 'AGENTS.md'));
    const trustMod = await import('./harness/trust.ts');
    const trust = trustMod.resolveTrust(cwd, { approve: rest.includes('--approve'), noApprove: rest.includes('--no-approve'), home: homeMod.baseDir() });
    // With a UI the TUI asks; without one, print this line
    if (trust.hasProtected && !trust.granted && rest.includes('--plain')) {
      process.stderr.write(`这个目录有 ${trust.protectedPaths.length} 处可执行资源，未信任，已跳过（--approve 或 /trust 可授权）\n`);
    }
    let hinted = false;
    const resumeHint = () => {
      if (hinted) return;
      hinted = true;
      process.stdout.write(`\n要继续这次会话：\n  cd ${cwd} && myos -c\n  cd ${cwd} && myos --resume ${session.id}\n`);
    };
    templates = loadTemplates(cwd, { home: homeMod.baseDir(), allowProject: trust.granted });
    // Title shows the model/thinking actually in effect (a resumed session
    // keeps its durable model, which may differ from the startup tier).
    const effective = await session.settings();
    const effectiveModelLabel = effective.model ? (modelLabel(chatProfile(), effective.model) ?? `${effective.model.provider}/${effective.model.modelId}`) : `${ref.provider}/${ref.model}`;
    const title = `MYOS · ${cwd.split('/').pop()} · ${effectiveModelLabel} · ${effective.thinkingLevel ?? 'off'}`;
    const hints = initialized ? [] : ['输入 /init 生成项目说明（AGENTS.md）。'];
    // Ask once at startup instead of making the user memorize a command (Claude Code and pi both do this).
    // Non-interactive runs (--plain, pipes) never ask; they simply do not load, matching pi -p.
    const trustPrompt = trust.hasProtected && trust.source === 'default' && !rest.includes('--plain')
      ? {
          // Show relative paths: a long absolute path wraps and hides which entry it is
          paths: trust.protectedPaths.map((p) => (p.startsWith(cwd + '/') ? p.slice(cwd.length + 1) : p)),
          choose: async (choice: 'once' | 'always' | 'deny') => {
            if (choice === 'deny') return '这次不加载项目级的 skills 与扩展';
            approved = true;
            if (choice === 'always') {
              trustMod.saveTrust(trust.saveDir ?? cwd, true, homeMod.baseDir());
              await reopen(session.id);
              return `已受信任并记住：${trust.saveDir ?? cwd}（项目级 skills 与扩展已生效）`;
            }
            await reopen(session.id);
            return '本次已加载（下次进来还会再问）';
          },
        }
      : undefined;

    if (rest.includes('--plain')) {
      const { startPlain } = await import('./tui/plain.ts');
      await startPlain({
        title, home: projHome, ask: askFn, ctx: sessionCtx,
        // /exit calls process.exit: the hint must print before exiting or it is never seen
        onExit: async () => { resumeHint(); await session.close(); },
      });
      resumeHint();   // resumeHint();   // also hint when the input stream ends (pipes)
      return 0;
    }

    try {
      await startChatTui({
        title, hints, trust: trustPrompt, home: projHome, ctx: sessionCtx,
        inline: rest.includes('--inline'),
        cwd: cwd.split('/').pop(),
        absCwd: cwd,
        sessionId: session.id,
        loadHistory: () => session.history(12),
        onSessionSwitched: (fn: () => void) => { onSessionSwitched = fn; },
        onImage: (bytes: Uint8Array) => {
          // The clipboard yields raw bytes; detect PNG by its magic number (the usual format on macOS)
          const isPng = bytes[0] === 0x89 && bytes[1] === 0x50;
          pastedImages.push({
            path: '<clipboard>',
            mimeType: isPng ? 'image/png' : 'image/jpeg',
            data: Buffer.from(bytes).toString('base64'),
          });
        },
        listModels: async (registry = false) =>
          profileMod.listModelNames(registry ? profile : chatProfile())
            .filter((x) => x.kind !== 'role')   // .filter((x) => x.kind !== 'role')   // the judge is not a chat model
            .map((x) => ({
              id: x.name,
              name: x.name,
              description: `${x.ref.provider}/${x.ref.model}${x.kind === 'tier' ? ' · 档位' : ''}`,
            })),
        listSessions: async () => {
          const now = Date.now();
          // Summaries come from the event stream (first prompt plus last activity); no new state
          return homeMod.sessionSummaries(projHome).map((s) => {
            const mins = Math.round((now - s.lastUsedAt) / 60000);
            const when = mins < 1 ? '刚刚' : mins < 60 ? `${mins} 分钟前` : mins < 1440 ? `${Math.round(mins / 60)} 小时前` : `${Math.round(mins / 1440)} 天前`;
            const what = s.firstText ? s.firstText.replace(/\s+/g, ' ') : `${s.runs} 次运行`;
            return { id: s.id, label: `${when} · ${what}${s.id === session.id ? ' · 当前' : ''}` };
          });
        },
        modelLabel: effectiveModelLabel,
        thinkingLabel: effective.thinkingLevel,
        branch: branchName(cwd),
        status: async () => {
          const { model, thinkingLevel } = await session.settings();
          const active = model && models.getModel(model.provider, model.modelId);
          const stats = await session.stats();
          const label = modelLabel(chatProfile(), model) ?? 'no-model';
          // Right side mirrors pi: provider prefix when needed, thinking level for reasoning models
          const right = active?.reasoning ? `${label} • ${thinkingLevel === 'off' ? 'thinking off' : thinkingLevel}` : label;
          return { model: right, thinking: thinkingLevel, session: session.id, usage: { ...stats } };
        },
        ask: askFn,
        onExit: async () => { resumeHint(); await session.close(); },
      });
    } catch (e) {
      // Without a TTY (pipes, CI) the TUI cannot start; never pretend it did
      process.stderr.write(`TUI 启动失败：${(e as Error).message}\n没有终端时用：myos --plain\n`);
      return 3;
    }
    // The TUI owns exiting (it calls process.exit itself).
    // This must hang: returning 0 from main lets process.exit(0) kill the UI right after it starts.
    return await new Promise<number>(() => {});
  }

  usage();
  return 2;
}

// Under npm link, argv[1] is the symlink and import.meta.url the real path; comparing them directly is never equal and nothing runs
function isEntrypoint(): boolean {
  const arg = process.argv[1];
  if (!arg) return false;
  const self = fileURLToPath(import.meta.url);
  try {
    return realpathSync(arg) === realpathSync(self);
  } catch {
    return arg === self;
  }
}

/** Marker the supervisor reads to tell a business exit from a Node crash. */
export const EXPECTED_EXIT_MARKER = 'MYOS_EXPECTED_EXIT';

/**
 * Independent descriptor carrying the exit marker. The supervisor passes
 * its pipe as fd 3 (MYOS_EXIT_FD) so stderr stays inherited: a prompt with
 * no trailing newline reaches the terminal before input, and business
 * output can never glue itself onto the marker line and break parsing.
 */
export function exitMarkerFd(env: NodeJS.ProcessEnv = process.env): number {
  const n = env.MYOS_EXIT_FD == null ? NaN : Number(env.MYOS_EXIT_FD);
  return Number.isInteger(n) && n > 2 ? n : 3;
}

/**
 * Mark an expected business exit on the supervisor's marker descriptor,
 * synchronously so process.exit cannot truncate it. bin/supervise.mjs uses
 * the same literal because it must stay a zero-dependency single file; a
 * real Node crash writes no marker and is therefore classified as a crash
 * even though it exits 1. The stderr fallback only fires when the marker
 * descriptor is absent (an older supervisor still reading stderr).
 */
export function markExpectedExit(code: number): void {
  // Only a supervised child needs the marker; a direct run must never print it.
  if (process.env.MYOS_SUPERVISED !== '1') return;
  const line = `[${EXPECTED_EXIT_MARKER} code=${code}]\n`;
  try { writeFileSync(exitMarkerFd(), line); return; } catch { /* fall through to stderr */ }
  try { writeFileSync(2, line); } catch { /* marking must never fail the exit */ }
}

if (isEntrypoint()) {
  main(process.argv).then((c) => { markExpectedExit(c); process.exit(c); }).catch(async (e) => {
    if (isRecoveryBlocked(e)) { markExpectedExit(3); await printRecoveryBlocked(e); process.exit(3); }
    throw e;
  });
}
