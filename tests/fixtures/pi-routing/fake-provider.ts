/**
 * Offline fake provider extension for the Pi routing smoke script.
 *
 * Registers provider `fake` with models a, b, c, "c:free" and d, plus a
 * virtual model v sharing the same provider, all served by a
 * custom streamSimple handler. Behavior is scripted through
 * FAKE_PROVIDER_SCENARIO (JSON) and every dispatch is appended to
 * FAKE_PROVIDER_LOG (JSONL) so the smoke script can assert request sequences.
 *
 * Scenario item: { "mode": "429" | "error" | "503" | "mixed503429" | "mixed429503" | "mixed429503comma" | "httpMixed503429" | "httpMixed429503" | "mixed408429" | "mixed429408" | "quantity429" | "quantityPct429" | "quantityPct429Reverse" | "slashRate429" | "slashRate429Reverse" | "timedOut408429" | "timedOut429408" | "429partial" | "text" | "toolFirst",
 *   "times"?: number, "retryAfterSeconds"?: number, "delayMs"?: number }
 * A missing item means "text". "toolFirst" emits one tool call first, then
 * text on the next request of the same model. "503" emits a host-retryable
 * service-unavailable error. "429partial" emits accepted text plus a 429.
 * "delayMs" postpones the response (the dispatch is still logged at call
 * time) so a smoke run can let a schedule boundary pass mid-turn.
 */
import { appendFileSync } from "node:fs";
import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const PROVIDER = "fake";
const MODELS = ["a", "b", "c", "c:free", "d"];
const NON_REASONING = new Set(["d"]);

function scenario(): Record<string, { mode?: string; times?: number; retryAfterSeconds?: number; delayMs?: number }> {
  const raw = process.env.FAKE_PROVIDER_SCENARIO;
  if (!raw) return {};
  try { return JSON.parse(raw); } catch { return {}; }
}

function logDispatch(modelId: string, thinking: unknown, attempt: number, mode: string): void {
  const file = process.env.FAKE_PROVIDER_LOG;
  if (!file) return;
  appendFileSync(file, `${JSON.stringify({ model: modelId, thinking: thinking ?? null, attempt, mode })}\n`, "utf8");
}

function baseMessage(model: { provider: string; id: string }, thinkingLevel: unknown): AssistantMessage {
  return {
    role: "assistant",
    content: [],
    api: "openai-completions" as AssistantMessage["api"],
    provider: model.provider as AssistantMessage["provider"],
    model: model.id,
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: "stop",
    timestamp: Date.now(),
    ...(thinkingLevel ? { thinkingLevel: thinkingLevel as AssistantMessage["thinkingLevel"] } : {}),
  };
}

export default function (pi: ExtensionAPI): void {
  const counts = new Map<string, number>();
  const scenarioMap = scenario();
  pi.registerProvider(PROVIDER, {
    name: "Fake (offline)",
    apiKey: "fake",
    baseUrl: "http://127.0.0.1/",
    api: "openai-completions",
    models: MODELS.map((id) => ({
      id,
      name: `Fake ${id}`,
      input: ["text"] as const,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      reasoning: !NON_REASONING.has(id),
      thinkingLevelMap: { off: "off", low: "low", medium: "medium", high: "high", xhigh: null, max: null },
      contextWindow: 8192,
      maxTokens: 256,
    })),
    streamSimple: (model, _context, options) => {
      const attempt = (counts.get(model.id) ?? 0) + 1;
      counts.set(model.id, attempt);
      const item = scenarioMap[model.id] ?? {};
      const mode = item.mode ?? "text";
      const times = item.times ?? 1;
      const thinking = (options as { reasoning?: unknown } | undefined)?.reasoning;
      const stream = createAssistantMessageEventStream();
      // Log at call time: the route decision happened now, even when the
      // response below is deliberately delayed across a schedule boundary.
      logDispatch(model.id, thinking, attempt, mode);
      const emit = () => {
        void options?.onResponse?.({ status: mode === "429" && attempt <= times ? 429 : 200, headers: item.retryAfterSeconds !== undefined ? { "retry-after": String(item.retryAfterSeconds) } : {} }, model);
        if (mode === "429" && attempt <= times) {
          const failed = baseMessage(model, thinking);
          failed.stopReason = "error";
          failed.errorMessage = `429 rate limit exceeded for fake/${model.id} (attempt ${attempt})`;
          stream.push({ type: "start", partial: failed });
          stream.end(failed);
          return;
        }
        if (mode === "error" && attempt <= times) {
          const failed = baseMessage(model, thinking);
          failed.stopReason = "error";
          failed.errorMessage = `500 internal error from fake/${model.id} (attempt ${attempt})`;
          stream.push({ type: "start", partial: failed });
          stream.end(failed);
          return;
        }
        if (mode === "mixed503429" && attempt <= times) {
          const failed = baseMessage(model, thinking);
          failed.stopReason = "error";
          failed.errorMessage = `503 Service temporarily unavailable; upstream error 429 for fake/${model.id} (attempt ${attempt})`;
          stream.push({ type: "start", partial: failed });
          stream.end(failed);
          return;
        }
        if ((mode === "mixed429503" || mode === "mixed429503comma") && attempt <= times) {
          const failed = baseMessage(model, thinking);
          failed.stopReason = "error";
          failed.errorMessage = mode === "mixed429503"
            ? `upstream error 429; 503 Service temporarily unavailable for fake/${model.id} (attempt ${attempt})`
            : `upstream error 429, 503 Service temporarily unavailable for fake/${model.id} (attempt ${attempt})`;
          stream.push({ type: "start", partial: failed });
          stream.end(failed);
          return;
        }
        if (mode === "httpMixed503429" && attempt <= times) {
          const failed = baseMessage(model, thinking);
          failed.stopReason = "error";
          failed.errorMessage = `HTTP/1.1 503 Service Unavailable; upstream error 429 for fake/${model.id} (attempt ${attempt})`;
          stream.push({ type: "start", partial: failed });
          stream.end(failed);
          return;
        }
        if (mode === "httpMixed429503" && attempt <= times) {
          const failed = baseMessage(model, thinking);
          failed.stopReason = "error";
          failed.errorMessage = `upstream error 429; HTTP/2 503 Service Unavailable for fake/${model.id} (attempt ${attempt})`;
          stream.push({ type: "start", partial: failed });
          stream.end(failed);
          return;
        }
        if (mode === "mixed408429" && attempt <= times) {
          const failed = baseMessage(model, thinking);
          failed.stopReason = "error";
          failed.errorMessage = `408 Request Timeout; upstream error 429 for fake/${model.id} (attempt ${attempt})`;
          stream.push({ type: "start", partial: failed });
          stream.end(failed);
          return;
        }
        if (mode === "mixed429408" && attempt <= times) {
          const failed = baseMessage(model, thinking);
          failed.stopReason = "error";
          failed.errorMessage = `upstream error 429; 408 Request Timeout for fake/${model.id} (attempt ${attempt})`;
          stream.push({ type: "start", partial: failed });
          stream.end(failed);
          return;
        }
        if (mode === "quantityPct429" && attempt <= times) {
          const failed = baseMessage(model, thinking);
          failed.stopReason = "error";
          failed.errorMessage = `429 Too Many Requests; 100%; continue after 60 seconds for fake/${model.id} (attempt ${attempt})`;
          stream.push({ type: "start", partial: failed });
          stream.end(failed);
          return;
        }
        if (mode === "quantityPct429Reverse" && attempt <= times) {
          const failed = baseMessage(model, thinking);
          failed.stopReason = "error";
          failed.errorMessage = `100%; continue after 60 seconds; 429 Too Many Requests for fake/${model.id} (attempt ${attempt})`;
          stream.push({ type: "start", partial: failed });
          stream.end(failed);
          return;
        }
        if (mode === "slashRate429" && attempt <= times) {
          const failed = baseMessage(model, thinking);
          failed.stopReason = "error";
          failed.errorMessage = `429 Too Many Requests; 100 req/min for fake/${model.id} (attempt ${attempt})`;
          stream.push({ type: "start", partial: failed });
          stream.end(failed);
          return;
        }
        if (mode === "slashRate429Reverse" && attempt <= times) {
          const failed = baseMessage(model, thinking);
          failed.stopReason = "error";
          failed.errorMessage = `100 token/s; 429 Too Many Requests for fake/${model.id} (attempt ${attempt})`;
          stream.push({ type: "start", partial: failed });
          stream.end(failed);
          return;
        }
        if (mode === "timedOut408429" && attempt <= times) {
          const failed = baseMessage(model, thinking);
          failed.stopReason = "error";
          failed.errorMessage = `408 Request timed out; upstream error 429 for fake/${model.id} (attempt ${attempt})`;
          stream.push({ type: "start", partial: failed });
          stream.end(failed);
          return;
        }
        if (mode === "timedOut429408" && attempt <= times) {
          const failed = baseMessage(model, thinking);
          failed.stopReason = "error";
          failed.errorMessage = `upstream error 429; 408 Request timed out for fake/${model.id} (attempt ${attempt})`;
          stream.push({ type: "start", partial: failed });
          stream.end(failed);
          return;
        }
        if (mode === "quantity429" && attempt <= times) {
          const failed = baseMessage(model, thinking);
          failed.stopReason = "error";
          failed.errorMessage = `429 Too Many Requests; 100 requests per minute for fake/${model.id} (attempt ${attempt})`;
          stream.push({ type: "start", partial: failed });
          stream.end(failed);
          return;
        }
        if (mode === "503" && attempt <= times) {
          const failed = baseMessage(model, thinking);
          failed.stopReason = "error";
          failed.errorMessage = `503 Service temporarily unavailable for fake/${model.id} (attempt ${attempt})`;
          stream.push({ type: "start", partial: failed });
          stream.end(failed);
          return;
        }
        if (mode === "429partial" && attempt <= times) {
          const failed = baseMessage(model, thinking);
          failed.stopReason = "error";
          failed.errorMessage = `429 rate limit exceeded for fake/${model.id} (attempt ${attempt})`;
          failed.content = [{ type: "text", text: "half done" }];
          stream.push({ type: "start", partial: failed });
          stream.end(failed);
          return;
        }
        if (mode === "toolFirst" && attempt === 1) {
          const msg = baseMessage(model, thinking);
          msg.content = [{ type: "toolCall", id: "call_1", name: "bash", arguments: { command: "echo hi" } }];
          msg.stopReason = "toolUse";
          stream.push({ type: "start", partial: msg });
          stream.end(msg);
          return;
        }
        const msg = baseMessage(model, thinking);
        msg.content = [{ type: "text", text: `reply from ${model.id}` }];
        stream.push({ type: "start", partial: msg });
        stream.push({ type: "done", reason: "stop", message: msg });
        stream.end(msg);
      };
      if (item.delayMs && item.delayMs > 0) setTimeout(emit, item.delayMs);
      else queueMicrotask(emit);
      return stream;
    },
  });
  // A virtual model under the same provider as the physical models:
  // the host lists it with api "pi-virtual" and must never dispatch it
  // directly. Its route is only used when it is selected itself.
  // Test-only tree navigation: the RPC protocol has no navigate_tree
  // command, so the smoke script needs a command that performs the same
  // host tree switch a user gets in interactive mode.
  pi.registerCommand("__navigate-tree", {
    description: "test-only: navigate the session tree to an entry id",
    handler: async (args, ctx) => {
      const target = args.trim();
      if (target) await ctx.navigateTree(target);
    },
  });
  pi.registerVirtualModel({
    provider: PROVIDER,
    id: "v",
    name: "Fake Virtual V",
    thinkingLevels: ["off", "low", "medium", "high"],
    route(request, ctx) {
      const target = ctx.modelRegistry.find(PROVIDER, "a");
      if (!target) throw new Error("Fake Virtual V target missing");
      return { model: target, thinkingLevel: request.thinkingLevel as never };
    },
  });
}
