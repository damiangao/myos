/**
 * Standalone Pi model-routing extension.
 *
 * Load with `pi -e src/pi-route/index.ts`, then select a `route/<name>`
 * virtual model in /model. Policy comes from PI_ROUTE_POLICY, else from
 * `<agentDir>/model-routing/policy.yaml`. No MYOS service, database, or
 * account-quota ledger is involved; cooldowns are local memory only.
 *
 * User steps: /routes to inspect, /routes allow-free|deny-free to manage
 * free-candidate consent for this working directory, and a direct physical
 * model selection in /model to pin a model outside routing.
 */
import { getAgentDir } from '@earendil-works/pi-coding-agent';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { CooldownStore, defaultCooldownMs, retryAfterMsFromHeaders } from './cooldown.ts';
import { CONSENT_ENV, hasFreeConsent, grantFreeConsent, revokeFreeConsent } from './consent.ts';
import { decisionForBranch, renderDiagnostics, renderPinnedDiagnostics } from './diagnostics.ts';
import { isVirtualModelApi, limitDiagnostics, loadPolicy, policyPathFor } from './policy-adapter.ts';
import { decideRoute, observeAssistantMessageForCooldown, readState, retryAfterMsForMessage, type DecisionRecord, type PendingProviderResponse, type PiRouteState, type PhysicalModel } from './router.ts';
import type { CompiledPolicy } from '../route-core/types.ts';

const PROVIDER = 'route';
const ALL_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;

export default function (pi: ExtensionAPI): void {
  const agentDir = getAgentDir();
  const policyPath = policyPathFor(agentDir);
  let policy: CompiledPolicy;
  try {
    policy = loadPolicy(policyPath);
  } catch (error) {
    pi.registerCommand('routes', {
      description: 'Pi model routing: policy failed to load',
      handler: async (_args, ctx) => {
        ctx.ui.notify(`route: policy ${policyPath} failed to load: ${error instanceof Error ? error.message : String(error)}`, 'error');
      },
    });
    return;
  }

  const cooldown = new CooldownStore(defaultCooldownMs());
  const consentDir = `${agentDir}/model-routing`;
  // Last non-direct dispatch per route. Direct (out-of-loop) requests never
  // overwrite it, so /routes cannot show a compaction-style dispatch as
  // the main turn decision.
  const lastDecisions = new Map<string, DecisionRecord>();
  // Most recent provider response seen by this extension instance. The
  // host emits it before the stream is consumed, so its Retry-After can
  // be attributed to the finished message that follows it (and only it).
  let pendingResponse: PendingProviderResponse | undefined;
  const explicitThinking = new Set<string>(); // session ids with an explicit level

  const consentFor = (ctx: ExtensionContext, routeName: string) => hasFreeConsent(consentDir, ctx.cwd, routeName);

  for (const name of Object.keys(policy.routes)) {
    pi.registerVirtualModel<PiRouteState>({
      provider: PROVIDER,
      id: name,
      name: `Route ${name}`,
      thinkingLevels: [...ALL_LEVELS],
      route(request, ctx) {
        const sessionId = ctx.sessionManager.getSessionId();
        const registry = {
          find: (provider: string, modelId: string): PhysicalModel | undefined => {
            const found = ctx.modelRegistry.find(provider, modelId);
            return found ? { provider: found.provider, id: found.id, api: found.api, reasoning: found.reasoning, thinkingLevelMap: found.thinkingLevelMap } : undefined;
          },
          hasAuth: (provider: string, modelId: string): boolean => {
            const found = ctx.modelRegistry.find(provider, modelId);
            return !!found && ctx.modelRegistry.hasConfiguredAuth(found);
          },
        };
        const toModel = (m: PhysicalModel) => ctx.modelRegistry.find(m.provider, m.id)!;
        const outcome = decideRoute({
          policy,
          routeName: name,
          now: new Date(),
          registry,
          cooldown,
          consent: (route) => consentFor(ctx, route),
          explicitThinking: explicitThinking.has(sessionId),
          request: {
            reason: request.reason,
            thinkingLevel: request.thinkingLevel,
            state: readState(request.state),
            previous: request.previous ? { model: { provider: request.previous.model.provider, id: request.previous.model.id, api: request.previous.model.api, reasoning: request.previous.model.reasoning, thinkingLevelMap: request.previous.model.thinkingLevelMap } as PhysicalModel, thinkingLevel: request.previous.thinkingLevel } : undefined,
            failed: request.failed ? { model: { provider: request.failed.model.provider, id: request.failed.model.id, api: request.failed.model.api, reasoning: request.failed.model.reasoning, thinkingLevelMap: request.failed.model.thinkingLevelMap } as PhysicalModel, thinkingLevel: request.failed.thinkingLevel, message: { ...request.failed.message, api: (request.failed.message as { api?: string }).api } } : undefined,
          },
        });
        const model = toModel(outcome.model);
        if (request.reason !== 'direct') lastDecisions.set(name, outcome.decision);
        return { model, thinkingLevel: outcome.thinkingLevel as never, state: outcome.state };
      },
    });
  }

  // Cooldowns are observed from finished assistant messages, whose
  // provider/model identity is known. The provider-response hook carries
  // no model identity, so it never cools anything by itself; it only
  // contributes a Retry-After duration to the next finished message.
  // Observing at message end (rather than only at a host retry) means a
  // verified 429 still cools its model when the host does not retry.
  pi.on('after_provider_response', (event) => {
    pendingResponse = {
      status: event.status,
      retryAfterMs: event.status === 429 ? retryAfterMsFromHeaders(event.headers, Date.now()) : undefined,
      atMs: Date.now(),
    };
  });

  // Every assistant dispatch (routed, pinned, or direct) starts a new
  // message: clear the observation marker for its physical model so a
  // failure of this dispatch can be observed anew. Duplicate
  // message_end notifications have no new message_start between them,
  // so they stay deduplicated.
  pi.on('message_start', (event) => {
    const message = event.message;
    if (message.role !== 'assistant') return;
    if (message.provider && message.model && message.provider !== PROVIDER && !isVirtualModelApi(message.api)) {
      cooldown.clearObserved(CooldownStore.keyOf(message.provider, message.model));
    }
  });

  pi.on('message_end', (event) => {
    const message = event.message;
    if (message.role !== 'assistant') return;
    // A successful message for a physical model ends any prior failure
    // observation for it, so a later new failure can be observed again.
    if (message.provider && message.model && !isVirtualModelApi(message.api) && message.stopReason !== 'error' && message.stopReason !== 'aborted') {
      cooldown.clearObserved(CooldownStore.keyOf(message.provider, message.model));
    }
    const retryAfterMs = retryAfterMsForMessage(pendingResponse, Date.now());
    observeAssistantMessageForCooldown(
      cooldown,
      {
        stopReason: message.stopReason,
        errorMessage: message.errorMessage,
        content: message.content as { type: string; text?: string }[],
        provider: message.provider,
        model: message.model,
        api: message.api,
      },
      retryAfterMs,
      new Date(),
    );
    pendingResponse = undefined;
  });

  // Pi also fires thinking_level_select when a model switch re-applies a
  // level. Only a level change without a model switch is an explicit user
  // override, so model_select clears the flag for that session.
  pi.on('thinking_level_select', (_event, ctx) => {
    explicitThinking.add(ctx.sessionManager.getSessionId());
  });

  pi.on('model_select', (_event, ctx) => {
    // Selection alone is not a dispatch: forgetting an observation here
    // would let a duplicate notification for the previous failure be
    // re-recorded with the default cooldown before any request is sent.
    // The actual dispatch boundary is message_start (and the route
    // decisions in router.ts, which only run when the host dispatches).
    explicitThinking.delete(ctx.sessionManager.getSessionId());
  });

  // A session-tree switch moves to a different branch of the same
  // session. Cached route decisions cannot be attributed to the new
  // branch even when every compared field happens to match (two leaves
  // can select the same model for different skip reasons), so the cache
  // is dropped instead of lending one leaf's explanation to another.
  pi.on('session_tree', () => {
    lastDecisions.clear();
  });

  pi.registerCommand('routes', {
    description: 'Show Pi model-routing selection, candidates, cooling and consent',
    handler: async (args, ctx) => {
      const action = args.trim();
      if (action === 'allow-free' || action === 'deny-free') {
        const current = ctx.model;
        if (!current || current.provider !== PROVIDER) {
          ctx.ui.notify('route: select a route/<name> model first, then run /routes allow-free|deny-free', 'warning');
          return;
        }
        const routeName = current.id;
        if (action === 'allow-free') {
          if (ctx.hasUI) {
            const ok = await ctx.ui.confirm(`Allow free candidates for route ${routeName} in this directory?`, `Directory: ${ctx.cwd}\nFree candidates may carry different data terms.`);
            // A cancel never writes a grant, even when an environment grant exists.
            if (!ok) {
              ctx.ui.notify('route: free-candidate consent not confirmed; nothing changed', 'info');
              return;
            }
          } else if (process.env[CONSENT_ENV] !== '1') {
            ctx.ui.notify('route: free-candidate consent not confirmed; nothing changed', 'info');
            return;
          }
          try {
            grantFreeConsent(consentDir, ctx.cwd, routeName);
          } catch (error) {
            ctx.ui.notify(`route: ${error instanceof Error ? error.message : String(error)}`, 'error');
            return;
          }
          ctx.ui.notify(`route: free candidates allowed for route/${routeName} in ${ctx.cwd}`, 'info');
        } else {
          try {
            revokeFreeConsent(consentDir, ctx.cwd, routeName);
          } catch (error) {
            ctx.ui.notify(`route: ${error instanceof Error ? error.message : String(error)}`, 'error');
            return;
          }
          ctx.ui.notify(`route: free candidates blocked for route/${routeName} in ${ctx.cwd}`, 'info');
        }
        return;
      }
      const current = ctx.model;
      // A pinned physical selection is independent of any route: show its
      // own state and actual dispatch, never a borrowed route decision.
      if (current && current.provider !== PROVIDER && !isVirtualModelApi(current.api)) {
        const branch = ctx.sessionManager.getBranch();
        let pinnedDispatch: string | undefined;
        for (let i = branch.length - 1; i >= 0; i--) {
          const entry = branch[i];
          if (entry.type === 'message' && entry.message.role === 'assistant' && !pinnedDispatch && !isVirtualModelApi(entry.message.api)) {
            const m = entry.message;
            pinnedDispatch = `${m.provider}/${m.model}${m.thinkingLevel ? ` thinking=${m.thinkingLevel}` : ''}`;
          }
        }
        ctx.ui.notify(renderPinnedDiagnostics({
          currentModel: `${current.provider}/${current.id}`,
          currentThinking: ctx.thinkingLevel,
          lastDispatch: pinnedDispatch,
        }), 'info');
        return;
      }
      if (current && current.provider !== PROVIDER && isVirtualModelApi(current.api)) {
        ctx.ui.notify(`route: a different virtual model is selected (${current.provider}/${current.id}); routing is off (select route/<name> in /model to enable routing)`, 'info');
        return;
      }
      if (!current || current.provider !== PROVIDER) {
        ctx.ui.notify('route: no route selected (select route/<name> in /model to enable routing; physical models stay pinned)', 'info');
        return;
      }
      const routeName = current.id;
      const branch = ctx.sessionManager.getBranch();
      let branchState: PiRouteState | undefined;
      let dispatch: string | undefined;
      for (let i = branch.length - 1; i >= 0; i--) {
        const entry = branch[i];
        if (entry.type === 'message' && entry.message.role === 'assistant' && !dispatch && !isVirtualModelApi(entry.message.api)) {
          const m = entry.message;
          dispatch = `${m.provider}/${m.model}${m.thinkingLevel ? ` thinking=${m.thinkingLevel}` : ''}`;
        }
        if (entry.type === 'custom' && entry.customType === 'pi.virtual-model-state') {
          const data = entry.data as { provider?: string; modelId?: string; state?: unknown } | undefined;
          if (data?.provider === PROVIDER && data?.modelId === routeName) {
            branchState = readState(data.state);
            if (branchState) break; // newest entry wins; older ones belong to earlier turns
          }
        }
      }
      // Only show a decision that belongs to this branch and route; a
      // decision from another route or branch would be stale, and a
      // branch without routing state has no decision to explain.
      const rawDecision = lastDecisions.get(routeName);
      const lastDecision = decisionForBranch(rawDecision, branchState);
      ctx.ui.notify(renderDiagnostics({
        policy, routeName,
        currentModel: current ? `${current.provider}/${current.id}` : undefined,
        currentThinking: ctx.thinkingLevel,
        lastDecision, branchState, cooldown, now: new Date(),
        consent: consentFor(ctx, routeName),
        limitNotes: limitDiagnostics(policy, routeName),
        lastDispatch: dispatch,
      }), 'info');
    },
  });
}
