// OpenRouter free-model adapter: offline Decisions protocol and wiring tests.
//
// Every case uses an injected fetch, a fake credential reader, a fake clock
// and a fake sleep. No test reaches a real endpoint: the fake fixture keeps
// the real `data` wrapper and the fake fetch asserts the fixed
// https://openrouter.ai host.
import { test } from 'node:test';
import assert from 'node:assert';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  OPENROUTER_ALLOWED_MODELS,
  OPENROUTER_ADAPTER_PROTOCOL_VERSION,
  OPENROUTER_RULE_VERSION,
  OPENROUTER_THRESHOLD,
  OPENROUTER_MIN_SPACING_MS,
  OPENROUTER_MIN_TIMEOUT_MS,
  OPENROUTER_DEFAULT_MAX_REQUESTS,
  OPENROUTER_MAX_REQUESTS_LIMIT,
  OPENROUTER_HTTP_OVERHEAD,
  OPENROUTER_QUOTA_MARGIN,
  OPENROUTER_API_BASE,
  OpenRouterError,
  isAllowedOpenRouterModel,
  openRouterEndpointsPath,
  buildOpenRouterQuestions,
  buildOpenRouterRequest,
  parseOpenRouterQuota,
  isOpenRouterZeroPrice,
  buildOpenRouterVersion,
  isCanonicalOpenRouterResponseModel,
} from '../../src/decision/openrouter-protocol.ts';
import {
  OpenRouterHttpBudget,
  readOpenRouterKeyFromText,
  createOpenRouterDecisionModel,
  type OpenRouterFetch,
  type OpenRouterFetchResponse,
  type OpenRouterDecisionModel,
} from '../../src/decision/openrouter-model.ts';
import { runReplay } from '../../src/decision/replay.ts';
import { valuesFor } from '../../src/decision/model.ts';
import type { TurnSummary, WindowSummary } from '../../src/decision/types.ts';
import { ev, makeSnapshot, readDecisions, resetSeq, TEST_RUN } from './decision-helpers.ts';

const ALLOWED = 'perplexity/pplx-decider-v1.3:free';
const BASE_MODEL = 'perplexity/pplx-decider-v1.3';
const SNAPSHOT_MODEL = `${BASE_MODEL}-20261112`;
const PROVIDER = 'Perplexity';
const FAKE_KEY = 'fake-openrouter-key-for-tests';
const KEY_URL = `${OPENROUTER_API_BASE}/api/v1/key`;
const ENDPOINTS_URL = `${OPENROUTER_API_BASE}/api/v1/models/perplexity/pplx-decider-v1.3:free/endpoints`;
const INFERENCE_URL = `${OPENROUTER_API_BASE}/api/v1/decisions`;

/** Minimal TurnSummary: the adapter only serializes it into state. */
function turnSummary(overrides: Partial<TurnSummary> = {}): TurnSummary {
  return {
    turnIndex: 0,
    taskIndex: 0,
    nodeId: 'turn-1',
    startSeq: 1,
    inputKind: 'task_input',
    inputPreview: 'fix the bug',
    inputRef: 'seq:1:judgment.recorded',
    taskInputPreview: 'fix the bug',
    answerPreview: 'patched, done',
    answerRef: 'seq:9:node.succeeded',
    tools: [],
    artifactCount: 0,
    terminal: 'succeeded',
    terminalReason: null,
    attribution: 'ok',
    readable: true,
    unreadableReason: null,
    refs: ['seq:1:judgment.recorded'],
    ...overrides,
  };
}

function windowSummary(overrides: Partial<WindowSummary> = {}): WindowSummary {
  return {
    endTurnIndex: 1,
    startTurnIndex: 0,
    windowSize: 2,
    turns: [
      { turnIndex: 0, completed: false, failedSig: 'x', toolSuccess: 0, readable: true },
      { turnIndex: 1, completed: false, failedSig: 'x', toolSuccess: 0, readable: true },
    ],
    refs: [],
    ...overrides,
  };
}

interface FetchCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | null;
  redirect: string | undefined;
}

/**
 * Counting fake fetch: serves queued handlers in order, records every call,
 * and refuses anything that is not on the fixed https://openrouter.ai host
 * so every test is guarded against reaching a real endpoint by accident.
 */
function fakeFetch(handlers: ((call: FetchCall, index: number) => Promise<OpenRouterFetchResponse>)[] = []): { fetchImpl: OpenRouterFetch; calls: FetchCall[] } {
  const calls: FetchCall[] = [];
  const fetchImpl: OpenRouterFetch = async (url, init) => {
    assert.ok(String(url).startsWith(`${OPENROUTER_API_BASE}/`), `fake fetch only serves the fixed host: ${url}`);
    calls.push({ url: String(url), method: init?.method ?? 'GET', headers: { ...(init?.headers ?? {}) }, body: init?.body ?? null, redirect: init?.redirect });
    const idx = calls.length - 1;
    const handler = handlers[idx];
    if (!handler) throw new Error(`unexpected fetch #${idx + 1}: ${url}`);
    return handler(calls[idx]!, idx);
  };
  return { fetchImpl, calls };
}

const jsonResponse = (payload: unknown, status = 200) => async () => new Response(JSON.stringify(payload), { status });

const quotaPayload = (data: Record<string, unknown>) => ({ data });

/** Raw endpoints HTTP fixture with the real `data` wrapper (never unwrapped). */
const endpointsPayload = (overrides: Record<string, unknown> = {}) => ({
  data: {
    id: ALLOWED,
    architecture: { output_modalities: ['decisions'] },
    endpoints: [{ provider_name: PROVIDER, model_id: ALLOWED, pricing: { prompt: '0', completion: '0', discount: 0 } }],
    ...overrides,
  },
});

/** One answers entry per candidate value from a probability map. */
const answersOf = (values: readonly string[], probabilities: Record<string, unknown>) =>
  Object.fromEntries(values.map((v) => [v, { type: 'noul', noul: probabilities[v], confidence: 0.8 }]));

/** Decisions success payload: answers map, base-or-snapshot model, pinned provider, cost 0. */
const inferencePayload = (answers: Record<string, unknown>, overrides: Record<string, unknown> = {}) => ({
  model: SNAPSHOT_MODEL,
  provider: PROVIDER,
  answers,
  usage: { cost: 0 },
  ...overrides,
});

function fakeClock(start = 1_000_000) {
  const sleeps: number[] = [];
  let now = start;
  return {
    now: () => now,
    advance: (ms: number) => {
      now += ms;
    },
    sleeps,
    sleep: async (ms: number, signal: AbortSignal) => {
      if (signal.aborted) throw new Error('aborted-during-spacing');
      sleeps.push(ms);
      now += ms;
    },
  };
}

function fakeReader(key: string = FAKE_KEY) {
  let reads = 0;
  return {
    read: () => {
      reads += 1;
      return key;
    },
    reads: () => reads,
  };
}

async function makeModel(
  options: {
    maxRequests?: number;
    fetchImpl: OpenRouterFetch;
    readKey?: () => string;
    clock?: ReturnType<typeof fakeClock>;
    modelId?: string;
  },
): Promise<OpenRouterDecisionModel> {
  const clock = options.clock ?? fakeClock();
  return createOpenRouterDecisionModel({
    modelId: options.modelId ?? ALLOWED,
    ...(options.maxRequests !== undefined ? { maxRequests: options.maxRequests } : {}),
    fetchImpl: options.fetchImpl,
    readKey: options.readKey ?? (() => FAKE_KEY),
    now: clock.now,
    sleep: clock.sleep,
  });
}

const decideTurn = (model: OpenRouterDecisionModel, overrides: Partial<TurnSummary> = {}) =>
  model.decide({
    judgment: 'turn-outcome',
    turn: turnSummary(overrides),
    allowedRefs: [],
    signal: new AbortController().signal,
  });

/** Default success answers selecting the first turn-outcome value. */
const okAnswers = (values: readonly string[] = valuesFor('turn-outcome')) =>
  answersOf(values, Object.fromEntries(values.map((v, i) => [v, i === 0 ? 0.9 : 0.01])));

/** A wired adapter with both prechecks served; returns calls + model. */
async function wiredModel(inferencePayloads: unknown[] = [inferencePayload(okAnswers())], maxRequests?: number) {
  const { fetchImpl, calls } = fakeFetch([
    jsonResponse(quotaPayload({ remaining: 500 })),
    jsonResponse(endpointsPayload()),
    ...inferencePayloads.map((p) => jsonResponse(p as Record<string, unknown>)),
  ]);
  const clock = fakeClock();
  const model = await makeModel({ fetchImpl, clock, ...(maxRequests !== undefined ? { maxRequests } : {}) });
  return { model, calls, clock };
}

// --- Frozen protocol: constants, allow-list, request shape -------------------

test('frozen protocol: exactly one allowed model, fixed host, documented bounds', () => {
  assert.deepEqual([...OPENROUTER_ALLOWED_MODELS], [ALLOWED]);
  assert.equal(isAllowedOpenRouterModel(ALLOWED), true);
  assert.equal(isAllowedOpenRouterModel('perplexity/pplx-decider-v1.3:free '), false);
  assert.equal(isAllowedOpenRouterModel('paid/model'), false);
  assert.equal(OPENROUTER_API_BASE, 'https://openrouter.ai');
  assert.equal(OPENROUTER_ADAPTER_PROTOCOL_VERSION, 'or-proto-v2');
  assert.equal(OPENROUTER_RULE_VERSION, 'r2');
  assert.equal(OPENROUTER_THRESHOLD, 0.5);
  assert.equal(OPENROUTER_MIN_SPACING_MS, 3200);
  assert.equal(OPENROUTER_MIN_TIMEOUT_MS, 10000);
  assert.equal(OPENROUTER_DEFAULT_MAX_REQUESTS, 20);
  assert.equal(OPENROUTER_MAX_REQUESTS_LIMIT, 100);
  assert.equal(OPENROUTER_HTTP_OVERHEAD, 3);
  assert.equal(OPENROUTER_QUOTA_MARGIN, 20);
  assert.equal(OPENROUTER_DEFAULT_MAX_REQUESTS + OPENROUTER_HTTP_OVERHEAD + OPENROUTER_QUOTA_MARGIN, 43, 'default quota floor is 43');
  assert.equal(OPENROUTER_MAX_REQUESTS_LIMIT + OPENROUTER_HTTP_OVERHEAD + OPENROUTER_QUOTA_MARGIN, 123, 'max quota floor is 123');
  assert.equal(openRouterEndpointsPath(ALLOWED), '/api/v1/models/perplexity/pplx-decider-v1.3:free/endpoints');
});

test('request shape: exactly model/state/questions object, one frozen noul question per candidate, golden frozen', () => {
  for (const judgment of ['turn-outcome', 'completion-evidence', 'progress-stagnation'] as const) {
    const questions = buildOpenRouterQuestions(judgment);
    assert.deepEqual(Object.keys(questions), [...valuesFor(judgment)], `${judgment}: one question per candidate, in order`);
    for (const [key, q] of Object.entries(questions)) {
      assert.match(key, /^[a-z][a-z0-9-]*$/, `${key}: question key matches the safe shape`);
      assert.equal(q.type, 'noul');
      assert.ok(q.instructions.length > 0 && q.criteria.true.length > 0 && q.criteria.false.length > 0, `${key}: instructions and both criteria are frozen`);
    }
  }
  // Complete golden: the frozen Chinese text is fixed in code and here.
  assert.deepEqual(buildOpenRouterQuestions('turn-outcome'), {
    completed: {
      type: 'noul',
      instructions: '判断该轮是否完成：轮次终端为成功、答案非空，并且有与任务动作匹配的工具结果证据；执行类任务不得只靠自述完成。',
      criteria: {
        true: '轮次终端成功，答案非空，且每类任务动作都有匹配的工具证据。',
        false: '终端非成功、答案为空，或任一任务动作缺少匹配证据。',
      },
    },
    'partially-completed': {
      type: 'noul',
      instructions: '判断该轮是否部分完成：已给出答复但存在未完成部分，例如工具失败或仅部分动作有证据。',
      criteria: {
        true: '已给出答案，但存在工具失败或部分动作缺少证据。',
        false: '全部动作均有证据（完成），或未形成答案（未完成或失败）。',
      },
    },
    blocked: {
      type: 'noul',
      instructions: '判断该轮是否中断阻塞：轮次以超时或用户中断等阻塞原因终止。',
      criteria: {
        true: '轮次终止原因为 timeout 或 aborted_by_user 等中断原因。',
        false: '轮次未以中断原因终止。',
      },
    },
    failed: {
      type: 'noul',
      instructions: '判断该轮是否失败：轮次终端为失败且原因不是中断类。',
      criteria: {
        true: '轮次终端为 node.failed 且原因不是中断类。',
        false: '轮次终端为成功，或以中断原因阻塞。',
      },
    },
    unknown: {
      type: 'noul',
      instructions: '判断该轮证据是否不足：缺输入、缺终端、答案空或不可读、轮次归属不明确时无法判定。',
      criteria: {
        true: '缺输入、缺终端、答案为空或不可读，或轮次归属不明确。',
        false: '输入、终端与答案齐全且归属明确。',
      },
    },
  });
  assert.deepEqual(buildOpenRouterQuestions('completion-evidence'), {
    supported: {
      type: 'noul',
      instructions: '核对答案的完成声明是否被证据支持：声明的每类动作都须有匹配证据。',
      criteria: {
        true: '答案有完成声明，且声明的每类动作都有匹配证据。',
        false: '答案无声明，或声明的任一类动作缺少匹配证据。',
      },
    },
    'insufficient-evidence': {
      type: 'noul',
      instructions: '判断完成声明是否证据不足：答案口头宣称完成但缺少匹配证据。',
      criteria: {
        true: '答案有完成声明，但至少一类动作缺少匹配证据。',
        false: '声明被证据支持，或答案不存在完成声明。',
      },
    },
    contradicted: {
      type: 'noul',
      instructions: '判断完成声明是否被结果矛盾：有完成声明但终端失败或工具结果失败。',
      criteria: {
        true: '答案有完成声明，且终端失败或存在工具失败。',
        false: '答案无完成声明，或结果没有失败。',
      },
    },
    'not-applicable': {
      type: 'noul',
      instructions: '判断答案是否未做完成声明：答案不含完成类表述时无需核对。',
      criteria: {
        true: '答案不含任何完成声明。',
        false: '答案含有完成声明。',
      },
    },
    unknown: {
      type: 'noul',
      instructions: '判断证据是否不足：缺输入、无答案或无终端、归属不明确时无法核对声明。',
      criteria: {
        true: '缺输入、无答案或无终端，或轮次归属不明确。',
        false: '输入、答案与终端齐全且归属明确。',
      },
    },
  });
  assert.deepEqual(buildOpenRouterQuestions('progress-stagnation'), {
    progress: {
      type: 'noul',
      instructions: '判断窗口是否在进展：末轮须经证据核验为完成（成功终端、输入、非空答案、无工具失败、归属 ok、任务动作证据匹配）。',
      criteria: {
        true: '末轮经证据核验为完成。',
        false: '末轮未通过完成核验。',
      },
    },
    stagnated: {
      type: 'noul',
      instructions: '判断窗口是否停滞：末两轮失败签名相同，且窗口内没有成功工具结果和完成轮。',
      criteria: {
        true: '末两轮失败签名相同，且窗口内零成功工具结果、无完成轮。',
        false: '末两轮失败签名不同，或窗口内有成功工具或完成轮。',
      },
    },
    unknown: {
      type: 'noul',
      instructions: '判断窗口证据是否不足：可读轮次少于 2 个或窗口含不可读轮次时无法判定。',
      criteria: {
        true: '可读轮次少于 2 个，或窗口内含不可读轮次。',
        false: '同任务窗口内至少有 2 个可读轮次。',
      },
    },
  });
});

test('request shape: exact top-level keys, decisions envelope, redacted capped state, no unconfirmed fields', () => {
  const secret = 'sk-proj-FAKE-SECRET-VALUE-123';
  const request = buildOpenRouterRequest(ALLOWED, 'turn-outcome', turnSummary({ inputPreview: `key ${secret}` }));
  assert.deepEqual(Object.keys(request), ['model', 'state', 'questions'], 'no messages, choices, array questions, or unconfirmed fields');
  assert.equal(request.model, ALLOWED);
  assert.equal(typeof request.questions, 'object');
  assert.ok(!Array.isArray(request.questions), 'questions is an object, never an array');
  assert.ok(!request.state.includes('FAKE-SECRET'), 'state never carries the raw secret');
  assert.ok(request.state.length <= 500, 'state is length-capped');
  const windowRequest = buildOpenRouterRequest(ALLOWED, 'progress-stagnation', windowSummary());
  assert.deepEqual(Object.keys(windowRequest), ['model', 'state', 'questions']);
  assert.ok(!windowRequest.state.includes(FAKE_KEY));
});

test('canonical response model rule: base only, or base plus an exact 8-digit date snapshot', () => {
  assert.equal(isCanonicalOpenRouterResponseModel(BASE_MODEL, ALLOWED), true);
  assert.equal(isCanonicalOpenRouterResponseModel(SNAPSHOT_MODEL, ALLOWED), true);
  assert.equal(isCanonicalOpenRouterResponseModel(`${BASE_MODEL}-00000000`, ALLOWED), true);
  assert.equal(isCanonicalOpenRouterResponseModel(ALLOWED, ALLOWED), false, 'the :free request id is not a canonical response model');
  assert.equal(isCanonicalOpenRouterResponseModel(`${BASE_MODEL}-2026111`, ALLOWED), false, '7 digits is not a snapshot');
  assert.equal(isCanonicalOpenRouterResponseModel(`${BASE_MODEL}-202611123`, ALLOWED), false, '9 digits is not a snapshot');
  assert.equal(isCanonicalOpenRouterResponseModel(`${BASE_MODEL}-latest`, ALLOWED), false, 'non-date suffix is guessed scope');
  assert.equal(isCanonicalOpenRouterResponseModel('other/model', ALLOWED), false);
  assert.equal(isCanonicalOpenRouterResponseModel(42, ALLOWED), false);
  assert.equal(isCanonicalOpenRouterResponseModel(undefined, ALLOWED), false, 'model is required');
});

test('quota parsing: remaining, free_model_daily_requests, limit-used; present-but-invalid never falls back', () => {
  assert.equal(parseOpenRouterQuota({ remaining: 7 }), 7);
  assert.equal(parseOpenRouterQuota({ remaining: 0 }), 0);
  assert.equal(parseOpenRouterQuota({ free_model_daily_requests: 9 }), 9);
  assert.equal(parseOpenRouterQuota({ limit: 50, used: 20 }), 30);
  assert.equal(parseOpenRouterQuota({ limit: 10, used: 10 }), 0);
  assert.equal(parseOpenRouterQuota({ limit: 10, used: 11 }), null, 'negative derived quota is untrusted');
  assert.equal(parseOpenRouterQuota({ limit: 50, usage: 20 }), null, 'usage (not used) does not derive a quota');
  assert.equal(parseOpenRouterQuota({ remaining: '50' }), null, 'string remaining is not accepted');
  assert.equal(parseOpenRouterQuota({ remaining: -1 }), null);
  assert.equal(parseOpenRouterQuota({ remaining: 1.5 }), null, 'fractional remaining is not accepted');
  assert.equal(parseOpenRouterQuota({}), null);
  assert.equal(parseOpenRouterQuota(null), null);
  assert.equal(parseOpenRouterQuota({ remaining: '50', free_model_daily_requests: 12 }), null, 'a present-but-invalid remaining never falls back');
  // Real nested quota object shape (bench preflight: { used: 0, limit: 1000, remaining: 1000 }).
  assert.equal(parseOpenRouterQuota({ free_model_daily_requests: { used: 0, limit: 1000, remaining: 1000 } }), 1000);
  assert.equal(parseOpenRouterQuota({ free_model_daily_requests: { used: 100, limit: 1000 } }), 900, 'a nested object without remaining derives limit-used');
  assert.equal(parseOpenRouterQuota({ free_model_daily_requests: 0 }), 0);
  assert.equal(parseOpenRouterQuota({ free_model_daily_requests: { remaining: 50, limit: 'x', used: 0 } }), 50, 'a valid nested remaining wins even when the sibling fields are junk');
  assert.equal(parseOpenRouterQuota({ free_model_daily_requests: { used: 0, limit: 1000, remaining: 1000 }, limit: 5, used: 4 }), 1000, 'the nested object outranks the outer limit-used');
  assert.equal(parseOpenRouterQuota({ free_model_daily_requests: { remaining: -1, limit: 1000, used: 0 } }), null, 'a present-but-invalid nested remaining never falls back');
  assert.equal(parseOpenRouterQuota({ free_model_daily_requests: { remaining: '1000', limit: 1000, used: 0 } }), null);
  assert.equal(parseOpenRouterQuota({ free_model_daily_requests: { used: 2000, limit: 1000 } }), null, 'used greater than limit inside the object is untrusted');
  assert.equal(parseOpenRouterQuota({ free_model_daily_requests: { limit: '1000', used: 0 } }), null, 'a present-but-invalid nested limit never falls back');
  assert.equal(parseOpenRouterQuota({ free_model_daily_requests: { limit: 1000 } }), null, 'a missing nested used is untrusted');
  assert.equal(parseOpenRouterQuota({ free_model_daily_requests: '1000' }), null, 'a string nested quota is rejected');
  assert.equal(parseOpenRouterQuota({ free_model_daily_requests: -5 }), null, 'a negative nested quota is rejected');
  assert.equal(parseOpenRouterQuota({ free_model_daily_requests: undefined } as Record<string, unknown>), null);
  assert.equal(parseOpenRouterQuota({ remaining: '50', limit: 100, used: 20 }), null, 'a present-but-invalid remaining never falls back to limit-used');
  assert.equal(parseOpenRouterQuota({ free_model_daily_requests: -1, limit: 100, used: 20 }), null, 'a present-but-invalid free_model_daily_requests never falls back');
});

test('zero-price check: public fees must be explicable zeros; unknown fee keys always fail', () => {
  assert.equal(isOpenRouterZeroPrice({ prompt: '0', completion: '0', discount: 0 }), true, 'request defaults to zero');
  assert.equal(isOpenRouterZeroPrice({ prompt: '0', completion: '0' }), true);
  assert.equal(isOpenRouterZeroPrice({ prompt: '0.0', completion: '0.00', request: 0 }), true);
  assert.equal(isOpenRouterZeroPrice({ prompt: '0', completion: '0', request: '0', discount: '0' }), true);
  assert.equal(isOpenRouterZeroPrice({ completion: '0', discount: 0 }), false, 'missing prompt fee fails');
  assert.equal(isOpenRouterZeroPrice({ prompt: '0', discount: 0 }), false, 'missing completion fee fails');
  assert.equal(isOpenRouterZeroPrice({ prompt: '0.0001', completion: '0' }), false);
  assert.equal(isOpenRouterZeroPrice({ prompt: '0', completion: 0.5 }), false);
  assert.equal(isOpenRouterZeroPrice({ prompt: '0', completion: '0', request: '0.01' }), false, 'a nonzero request fee fails');
  assert.equal(isOpenRouterZeroPrice({ prompt: '0', completion: '0', discount: 1 }), false, 'a nonzero discount fails');
  assert.equal(isOpenRouterZeroPrice({ prompt: '0', completion: '0', image: '0' }), false, 'an unknown fee key fails even at zero');
  assert.equal(isOpenRouterZeroPrice({ prompt: '0', completion: '0', request: '0', image: '0' }), false);
  assert.equal(isOpenRouterZeroPrice({ prompt: null, completion: '0' }), false);
  assert.equal(isOpenRouterZeroPrice({ prompt: 'free', completion: '0' }), false);
  assert.equal(isOpenRouterZeroPrice({ prompt: '', completion: '0' }), false, 'empty string is not an explicable zero');
  assert.equal(isOpenRouterZeroPrice(null), false);
  assert.equal(isOpenRouterZeroPrice('0'), false);
});

// --- Factory: validation order and prechecks --------------------------------

test('factory: unknown model and bad maxRequests fail before credential read and networking', async () => {
  for (const modelId of ['paid/model', `${ALLOWED} `, '']) {
    const reader = fakeReader();
    const { fetchImpl, calls } = fakeFetch([]);
    await assert.rejects(() => makeModel({ fetchImpl, readKey: reader.read, modelId }), OpenRouterError);
    assert.equal(reader.reads(), 0, `model ${JSON.stringify(modelId)} must fail before reading credentials`);
    assert.equal(calls.length, 0, 'unknown model must fail before any network');
  }
  for (const maxRequests of [0, 101, 1.5, Number.NaN]) {
    const reader = fakeReader();
    const { fetchImpl, calls } = fakeFetch([]);
    await assert.rejects(() => makeModel({ fetchImpl, readKey: reader.read, maxRequests }), OpenRouterError);
    assert.equal(reader.reads(), 0, `maxRequests ${maxRequests} must fail before reading credentials`);
    assert.equal(calls.length, 0);
  }
});

test('factory: missing credential fails with zero fetch and no content in the error', async () => {
  const { fetchImpl, calls } = fakeFetch([]);
  const caught = await makeModel({ fetchImpl, readKey: () => { throw new Error('no such file'); } }).then(() => null, (e: unknown) => e);
  if (!(caught instanceof Error)) throw caught ?? new Error('expected factory rejection');
  const error = caught;
  assert.equal(calls.length, 0, 'missing credential means no precheck and no inference');
  assert.ok(!error.message.includes(FAKE_KEY));
});

test('credential reader: only openrouter.key is accepted, file content never leaks into errors', () => {
  assert.equal(readOpenRouterKeyFromText(JSON.stringify({ openrouter: { key: FAKE_KEY } })), FAKE_KEY);
  for (const bad of ['{}', '{"openrouter":{}}', '{"openrouter":{"key":""}}', '{"openrouter":{"key":42}}', 'not json']) {
    assert.throws(() => readOpenRouterKeyFromText(bad), (e: unknown) => e instanceof Error && !String((e as Error).message).includes('FAKE-SECRET'));
  }
  assert.throws(() => readOpenRouterKeyFromText('{"other":{"key":"sk-proj-FAKE-SECRET-VALUE-123"}}'), (e: unknown) => !String((e as Error).message).includes('FAKE-SECRET'));
});

test('factory: key precheck gates quota before the endpoints precheck and any inference', async () => {
  const { fetchImpl, calls } = fakeFetch([jsonResponse(quotaPayload({ remaining: 42 }))]);
  await assert.rejects(() => makeModel({ fetchImpl }), /quota/);
  assert.equal(calls.length, 1, 'quota failure stops after the key precheck: zero inference');
  assert.equal(calls[0]?.url, KEY_URL);
  assert.equal(calls[0]?.redirect, 'manual');
  assert.equal(calls[0]?.headers.Authorization, `Bearer ${FAKE_KEY}`);

  const { fetchImpl: fetch43, calls: calls43 } = fakeFetch([jsonResponse(quotaPayload({ remaining: 43 })), jsonResponse(endpointsPayload()), jsonResponse(inferencePayload(okAnswers()))]);
  const model43 = await makeModel({ fetchImpl: fetch43 });
  assert.ok(model43.version.includes(OPENROUTER_ADAPTER_PROTOCOL_VERSION));
  await decideTurn(model43);
  assert.equal(calls43.length, 3, 'remaining 43 passes the default floor (2 prechecks + 1 inference)');
});

test('factory: quota threshold scales with maxRequests (122 fails, 123 passes at 100)', async () => {
  const low = fakeFetch([jsonResponse(quotaPayload({ remaining: 122 }))]);
  await assert.rejects(() => makeModel({ fetchImpl: low.fetchImpl, maxRequests: 100 }), /quota/);
  assert.equal(low.calls.length, 1);

  const high = fakeFetch([jsonResponse(quotaPayload({ remaining: 123 })), jsonResponse(endpointsPayload())]);
  const model = await makeModel({ fetchImpl: high.fetchImpl, maxRequests: 100 });
  assert.equal(high.calls.length, 2, 'remaining 123 passes the max-config floor');
  assert.ok(model.version.length > 0);
});

test('factory: quota field variants (free_model_daily_requests, limit-used) and untrusted rejection', async () => {
  const freeField = fakeFetch([jsonResponse(quotaPayload({ free_model_daily_requests: 100 })), jsonResponse(endpointsPayload())]);
  await makeModel({ fetchImpl: freeField.fetchImpl });
  assert.equal(freeField.calls.length, 2, 'free_model_daily_requests counts as remaining');

  // Real nested preflight shape passes the factory precheck end to end.
  const nested = fakeFetch([jsonResponse(quotaPayload({ usage: 11.7, free_model_daily_requests: { used: 0, limit: 1000, remaining: 1000 } })), jsonResponse(endpointsPayload()), jsonResponse(inferencePayload(okAnswers()))]);
  const nestedModel = await makeModel({ fetchImpl: nested.fetchImpl });
  await decideTurn(nestedModel);
  assert.equal(nested.calls.length, 3, 'the real nested quota object reaches inference');

  const derived = fakeFetch([jsonResponse(quotaPayload({ limit: 100, used: 20 })), jsonResponse(endpointsPayload())]);
  await makeModel({ fetchImpl: derived.fetchImpl });
  assert.equal(derived.calls.length, 2, 'limit-used counts as remaining');

  for (const data of [{ limit: 10, used: 20 }, { remaining: '500' }, { remaining: '50', limit: 100, used: 20 }, { free_model_daily_requests: { used: 2000, limit: 1000 } }, { free_model_daily_requests: { remaining: '1000', limit: 1000, used: 0 } }, { free_model_daily_requests: '500' }, {}, { remaining: -1 }]) {
    const untrusted = fakeFetch([jsonResponse(quotaPayload(data))]);
    await assert.rejects(() => makeModel({ fetchImpl: untrusted.fetchImpl }), /untrusted|quota/);
    assert.equal(untrusted.calls.length, 1, `untrusted quota ${JSON.stringify(data)} stops with zero inference`);
  }
});

test('factory: non-2xx key precheck fails closed without leaking the response body', async () => {
  const { fetchImpl, calls } = fakeFetch([async () => new Response(`401 body with ${FAKE_KEY} inside`, { status: 401 })]);
  const caught = await makeModel({ fetchImpl }).then(() => null, (e: unknown) => e);
  if (!(caught instanceof Error)) throw caught ?? new Error('expected factory rejection');
  const error = caught;
  assert.ok(error.message.includes('401'), `status is reported: ${error.message}`);
  assert.ok(!error.message.includes(FAKE_KEY), 'credential never appears in the error');
  assert.ok(!error.message.includes('401 body'), 'raw response body never appears in the error');
  assert.equal(calls.length, 1, 'no inference after an auth failure');
});

test('factory: endpoints precheck (raw data wrapper) requires decisions, exact model, one endpoint, pinned provider, zero prices', async () => {
  // The default fixture keeps the real `data` wrapper and is accepted.
  const ok = fakeFetch([jsonResponse(quotaPayload({ remaining: 500 })), jsonResponse(endpointsPayload()), jsonResponse(inferencePayload(okAnswers()))]);
  const okModel = await makeModel({ fetchImpl: ok.fetchImpl });
  await decideTurn(okModel);
  assert.equal(ok.calls.length, 3);
  assert.equal(ok.calls[1]?.url, ENDPOINTS_URL);

  const rejects: Record<string, Record<string, unknown>> = {
    'wrong id': endpointsPayload({ id: 'other/model:free' }),
    'missing id': { data: { architecture: { output_modalities: ['decisions'] }, endpoints: [{ provider_name: PROVIDER, model_id: ALLOWED, pricing: { prompt: '0', completion: '0' } }] } },
    'no decisions modality': endpointsPayload({ architecture: { output_modalities: ['text', 'image-output'] } }),
    'missing architecture': { data: { id: ALLOWED, endpoints: [{ provider_name: PROVIDER, model_id: ALLOWED, pricing: { prompt: '0', completion: '0' } }] } },
    'zero endpoints': { data: { id: ALLOWED, architecture: { output_modalities: ['decisions'] }, endpoints: [] } },
    'two endpoints': { data: { id: ALLOWED, architecture: { output_modalities: ['decisions'] }, endpoints: [{ provider_name: PROVIDER, model_id: ALLOWED, pricing: { prompt: '0', completion: '0' } }, { provider_name: 'Other', model_id: ALLOWED, pricing: { prompt: '0', completion: '0' } }] } },
    'model_id mismatch': endpointsPayload({ endpoints: [{ provider_name: PROVIDER, model_id: 'other/model', pricing: { prompt: '0', completion: '0', discount: 0 } }] }),
    'missing prompt price': endpointsPayload({ endpoints: [{ provider_name: PROVIDER, model_id: ALLOWED, pricing: { completion: '0', discount: 0 } }] }),
    'missing completion price': endpointsPayload({ endpoints: [{ provider_name: PROVIDER, model_id: ALLOWED, pricing: { prompt: '0', discount: 0 } }] }),
    'nonzero input price': endpointsPayload({ endpoints: [{ provider_name: PROVIDER, model_id: ALLOWED, pricing: { prompt: '0.01', completion: '0', discount: 0 } }] }),
    'nonzero request price': endpointsPayload({ endpoints: [{ provider_name: PROVIDER, model_id: ALLOWED, pricing: { prompt: '0', completion: '0', request: '0.01' } }] }),
    'nonzero discount': endpointsPayload({ endpoints: [{ provider_name: PROVIDER, model_id: ALLOWED, pricing: { prompt: '0', completion: '0', discount: 1 } }] }),
    'unknown fee key': endpointsPayload({ endpoints: [{ provider_name: PROVIDER, model_id: ALLOWED, pricing: { prompt: '0', completion: '0', image: '0' } }] }),
    'missing provider': endpointsPayload({ endpoints: [{ model_id: ALLOWED, pricing: { prompt: '0', completion: '0', discount: 0 } }] }),
  };
  for (const [name, payload] of Object.entries(rejects)) {
    const { fetchImpl, calls } = fakeFetch([jsonResponse(quotaPayload({ remaining: 500 })), jsonResponse(payload)]);
    await assert.rejects(() => makeModel({ fetchImpl }), OpenRouterError, name);
    assert.equal(calls.length, 2, `${name}: both prechecks happened, zero inference`);
    assert.equal(calls[1]?.url, ENDPOINTS_URL, name);
  }
});

// --- decide(): mapping, lockouts, spacing, budgets ---------------------------

test('decide: unique threshold selects via answers map, reason is templated locally, refs stay empty', async () => {
  const { model, calls } = await wiredModel();
  const out = await decideTurn(model);
  assert.equal(out.value, 'completed');
  assert.match(out.reason, /selected completed/);
  assert.deepEqual(out.refs, []);
  assert.equal(calls.length, 3);
  assert.equal(calls[2]?.url, INFERENCE_URL);
  assert.equal(calls[2]?.method, 'POST');
  assert.equal(calls[2]?.redirect, 'manual');
  assert.equal(calls[2]?.headers.Authorization, `Bearer ${FAKE_KEY}`);
  const body = JSON.parse(calls[2]?.body ?? '{}') as { model: string; state: string; questions: Record<string, { type: string; instructions: string; criteria: { true: string; false: string } }>; messages?: unknown; choices?: unknown };
  assert.deepEqual(Object.keys(body).sort(), ['model', 'questions', 'state'], 'body carries only the decisions fields');
  assert.equal(body.model, ALLOWED);
  assert.deepEqual(Object.keys(body.questions), [...valuesFor('turn-outcome')]);
  for (const q of Object.values(body.questions)) {
    assert.equal(q.type, 'noul');
    assert.ok(q.instructions.length > 0 && q.criteria.true.length > 0 && q.criteria.false.length > 0);
  }
  assert.equal(body.messages, undefined);
  assert.equal(body.choices, undefined);
});

test('decide: base model and snapshot model accepted; provider must match the pinned value', async () => {
  for (const modelName of [BASE_MODEL, SNAPSHOT_MODEL]) {
    const { model } = await wiredModel([inferencePayload(okAnswers(), { model: modelName })]);
    assert.equal((await decideTurn(model)).value, 'completed', `${modelName} is a canonical response model`);
  }
  // Optional id is ignored, not required.
  const { model } = await wiredModel([inferencePayload(okAnswers(), { id: 'decision-123' })]);
  assert.equal((await decideTurn(model)).value, 'completed');
});

test('decide: explicit unknown is recorded as a selection, abstention is marked abstain', async () => {
  const probabilities = (unknownP: number, rest: number) => Object.fromEntries(valuesFor('turn-outcome').map((v) => [v, v === 'unknown' ? unknownP : rest]));
  const explicit = await wiredModel([inferencePayload(answersOf(valuesFor('turn-outcome'), probabilities(0.8, 0.1)))]);
  const explicitOut = await decideTurn(explicit.model);
  assert.equal(explicitOut.value, 'unknown');
  assert.match(explicitOut.reason, /explicit-unknown/);
  assert.doesNotMatch(explicitOut.reason, /abstain/);

  const none = await wiredModel([inferencePayload(answersOf(valuesFor('turn-outcome'), probabilities(0.2, 0.2)))]);
  const noneOut = await decideTurn(none.model);
  assert.equal(noneOut.value, 'unknown');
  assert.match(noneOut.reason, /abstain/);

  const multipleAnswers = answersOf(valuesFor('turn-outcome'), Object.fromEntries(valuesFor('turn-outcome').map((v) => [v, v === 'completed' || v === 'failed' ? 0.6 : 0.1])));
  const multiple = await wiredModel([inferencePayload(multipleAnswers)]);
  const multipleOut = await decideTurn(multiple.model);
  assert.equal(multipleOut.value, 'unknown');
  assert.match(multipleOut.reason, /abstain/);
  assert.match(multipleOut.reason, /multiple/);
});

test('decide: window judgments request stagnation values from window summaries', async () => {
  const values = valuesFor('progress-stagnation');
  const answers = answersOf(values, Object.fromEntries(values.map((v, i) => [v, i === 2 ? 0.7 : 0.05])));
  const { fetchImpl, calls } = fakeFetch([
    jsonResponse(quotaPayload({ remaining: 500 })),
    jsonResponse(endpointsPayload()),
    async (call) => {
      const body = JSON.parse(call.body ?? '{}') as { questions: Record<string, { type: string }> };
      assert.deepEqual(Object.keys(body.questions), ['progress', 'stagnated', 'unknown']);
      assert.ok(Object.values(body.questions).every((q) => q.type === 'noul'));
      return new Response(JSON.stringify(inferencePayload(answers)), { status: 200 });
    },
  ]);
  const model = await makeModel({ fetchImpl });
  const out = await model.decide({ judgment: 'progress-stagnation', window: windowSummary(), allowedRefs: [], signal: new AbortController().signal });
  assert.equal(out.value, 'unknown');
  assert.match(out.reason, /explicit-unknown/);
  assert.equal(calls.length, 3);
});

test('decide: model/provider/cost/answers violations lock out all later calls', async () => {
  const badResponses: [string, Record<string, unknown>][] = [
    ['model with non-date suffix', inferencePayload(okAnswers(), { model: `${BASE_MODEL}-latest` })],
    ['model with 7-digit suffix', inferencePayload(okAnswers(), { model: `${BASE_MODEL}-2026111` })],
    ['model is the :free request id', inferencePayload(okAnswers(), { model: ALLOWED })],
    ['provider mismatch', inferencePayload(okAnswers(), { provider: 'Other' })],
    ['provider missing', (() => { const p = inferencePayload(okAnswers()) as Record<string, unknown>; delete p.provider; return p; })()],
    ['cost nonzero', inferencePayload(okAnswers(), { usage: { cost: 0.001 } })],
    ['cost missing', inferencePayload(okAnswers(), { usage: {} })],
    ['cost as string', inferencePayload(okAnswers(), { usage: { cost: '0' } })],
    ['missing answer', inferencePayload({ completed: { type: 'noul', noul: 0.9 } })],
    ['extra answer key', inferencePayload({ ...okAnswers(), surprise: { type: 'noul', noul: 0.5 } })],
    ['refusal answer', inferencePayload({ ...okAnswers(), completed: { type: 'refusal' } })],
    ['wrong answer type', inferencePayload({ ...okAnswers(), completed: { type: 'text', noul: 0.9 } })],
    ['nonfinite probability', inferencePayload(answersOf(valuesFor('turn-outcome'), Object.fromEntries(valuesFor('turn-outcome').map((v) => [v, Number.NaN]))))],
    ['out-of-bounds probability', inferencePayload(answersOf(valuesFor('turn-outcome'), Object.fromEntries(valuesFor('turn-outcome').map((v) => [v, 1.5]))))],
    ['probability wrong type', inferencePayload(answersOf(valuesFor('turn-outcome'), Object.fromEntries(valuesFor('turn-outcome').map((v) => [v, 'high']))))],
    ['probability missing', inferencePayload({ ...okAnswers(), completed: { type: 'noul', confidence: 0.8 } })],
    ['answers as array (old shape)', inferencePayload(okAnswers(), { answers: valuesFor('turn-outcome').map((v) => ({ value: v, probability: 0.5 })) })],
    ['old chat completions shape', { id: 'chatcmpl-1', model: SNAPSHOT_MODEL, choices: [{ message: { content: '{}' } }], usage: { cost: 0 } }],
    ['old array questions shape', { model: SNAPSHOT_MODEL, provider: PROVIDER, questions: valuesFor('turn-outcome').map((v) => ({ value: v, probability: 0.5 })), usage: { cost: 0 } }],
  ];
  for (const [name, payload] of badResponses) {
    const { fetchImpl, calls } = fakeFetch([jsonResponse(quotaPayload({ remaining: 500 })), jsonResponse(endpointsPayload()), jsonResponse(payload)]);
    const model = await makeModel({ fetchImpl });
    await assert.rejects(() => decideTurn(model), OpenRouterError, name);
    const afterFirst = calls.length;
    await assert.rejects(() => decideTurn(model), /locked/, name);
    assert.equal(calls.length, afterFirst, `${name}: a locked adapter makes zero further fetches`);
  }
});

test('decide: usage.cost is checked first - a cost anomaly outranks other violations', async () => {
  const badCostAndBadModel = inferencePayload(okAnswers(), { model: 'other/model', usage: { cost: 5 } });
  const { fetchImpl, calls } = fakeFetch([jsonResponse(quotaPayload({ remaining: 500 })), jsonResponse(endpointsPayload()), jsonResponse(badCostAndBadModel)]);
  const model = await makeModel({ fetchImpl });
  const caught = await decideTurn(model).then(() => null, (e: unknown) => e);
  if (!(caught instanceof Error)) throw caught ?? new Error('expected decide rejection');
  assert.match(caught.message, /cost/, `the cost anomaly is reported, not a business error: ${caught.message}`);
  const after = calls.length;
  await assert.rejects(() => decideTurn(model), /locked/);
  assert.equal(calls.length, after, 'cost anomaly locks all later network');
});

test('decide: non-2xx statuses and network failures lock out without leaking bodies or credentials', async () => {
  for (const status of [302, 401, 402, 403, 429, 500]) {
    const { fetchImpl, calls } = fakeFetch([
      jsonResponse(quotaPayload({ remaining: 500 })),
      jsonResponse(endpointsPayload()),
      async () => new Response(`status ${status} body ${FAKE_KEY}`, { status }),
    ]);
    const model = await makeModel({ fetchImpl });
    const caught = await decideTurn(model).then(() => null, (e: unknown) => e);
    if (!(caught instanceof Error)) throw caught ?? new Error('expected decide rejection');
    const error = caught;
    assert.ok(error.message.includes(String(status)), `status ${status} is reported`);
    assert.ok(!error.message.includes(FAKE_KEY), 'credential never leaks into the error');
    assert.ok(!error.message.includes(`status ${status} body`), 'raw response body never leaks into the error');
    const after = calls.length;
    await assert.rejects(() => decideTurn(model), /locked/);
    assert.equal(calls.length, after, `status ${status}: locked, no further fetches`);
  }

  const network = fakeFetch([
    jsonResponse(quotaPayload({ remaining: 500 })),
    jsonResponse(endpointsPayload()),
    async () => { throw new Error('fetch failed'); },
  ]);
  const netModel = await makeModel({ fetchImpl: network.fetchImpl });
  await assert.rejects(() => decideTurn(netModel), OpenRouterError);
  const afterNet = network.calls.length;
  await assert.rejects(() => decideTurn(netModel), /locked/);
  assert.equal(network.calls.length, afterNet, 'network failure locks out later calls');

  const badJson = fakeFetch([
    jsonResponse(quotaPayload({ remaining: 500 })),
    jsonResponse(endpointsPayload()),
    async () => new Response('{broken', { status: 200 }),
  ]);
  const badModel = await makeModel({ fetchImpl: badJson.fetchImpl });
  await assert.rejects(() => decideTurn(badModel), OpenRouterError);
  const afterJson = badJson.calls.length;
  await assert.rejects(() => decideTurn(badModel), /locked/);
  assert.equal(badJson.calls.length, afterJson, 'unreadable success body locks out later calls');
});

test('decide: missing summary fails without any fetch', async () => {
  const { model, calls } = await wiredModel();
  const before = calls.length;
  await assert.rejects(() => model.decide({ judgment: 'turn-outcome', allowedRefs: [], signal: new AbortController().signal }), /missing summary/);
  await assert.rejects(() => model.decide({ judgment: 'progress-stagnation', allowedRefs: [], signal: new AbortController().signal }), /missing summary/);
  assert.equal(calls.length, before, 'a caller-shape error never spends a request');
});

test('decide: inferences are serial with at least 3.2s spacing (fake clock)', async () => {
  const { model, clock } = await wiredModel([inferencePayload(okAnswers()), inferencePayload(okAnswers()), inferencePayload(okAnswers())]);
  await decideTurn(model);
  assert.deepEqual(clock.sleeps, [], 'the first inference does not wait');
  clock.advance(1000);
  await decideTurn(model);
  assert.deepEqual(clock.sleeps, [2200], 'the second inference waits out the remaining spacing');
  clock.advance(3200);
  await decideTurn(model);
  assert.deepEqual(clock.sleeps, [2200], 'no wait when the spacing is already satisfied');
});

test('decide: abort during spacing and mid-flight abort fail cleanly and lock out', async () => {
  const { model, calls } = await wiredModel([inferencePayload(okAnswers())]);
  await decideTurn(model);
  const secondSignal = new AbortController();
  secondSignal.abort();
  const before = calls.length;
  await assert.rejects(() => model.decide({ judgment: 'turn-outcome', turn: turnSummary(), allowedRefs: [], signal: secondSignal.signal }));
  assert.equal(calls.length, before, 'aborting during spacing sends no inference');
  await assert.rejects(() => decideTurn(model), /locked/);
  assert.equal(calls.length, before, 'locked after an aborted spacing wait');

  const hanging = fakeFetch([
    jsonResponse(quotaPayload({ remaining: 500 })),
    jsonResponse(endpointsPayload()),
    async () => {
      await new Promise<never>(() => {});
      throw new Error('unreachable');
    },
  ]);
  const hangModel = await makeModel({ fetchImpl: hanging.fetchImpl });
  const hangSignal = new AbortController();
  const pending = hangModel.decide({ judgment: 'turn-outcome', turn: turnSummary(), allowedRefs: [], signal: hangSignal.signal });
  hangSignal.abort();
  await assert.rejects(() => pending);
  const afterHang = hanging.calls.length;
  await assert.rejects(() => decideTurn(hangModel), /locked/);
  assert.equal(hanging.calls.length, afterHang, 'locked after a mid-flight abort');
});

test('budget: maxRequests counts every inference attempt including failures; the total cap holds', async () => {
  const budget = new OpenRouterHttpBudget(20);
  assert.equal(budget.maxTotalHttp, 23);
  assert.equal(budget.maxRequests, 20);
  assert.equal(budget.reserveHttp(), true);
  assert.equal(budget.reserveHttp(), true);
  for (let i = 0; i < 20; i += 1) {
    assert.equal(budget.reserveInference(), true, `inference attempt ${i + 1} fits`);
  }
  assert.equal(budget.reserveHttp(), true, 'one optional postcheck still fits in the total cap');
  assert.equal(budget.reserveHttp(), false, 'the 24th total request is refused');
  assert.equal(budget.reserveInference(), false, 'the 21st inference attempt is refused');

  const { model, calls } = await wiredModel([inferencePayload(okAnswers()), inferencePayload(okAnswers()), inferencePayload(okAnswers())], 2);
  await decideTurn(model);
  await decideTurn(model);
  await assert.rejects(() => decideTurn(model), /budget|exhausted/);
  assert.equal(calls.length, 4, '2 prechecks + 2 inference attempts, then no more sends');
});

test('postcheck: consumes the reserved request and honors lockout and budget', async () => {
  const { fetchImpl, calls } = fakeFetch([
    jsonResponse(quotaPayload({ remaining: 500 })),
    jsonResponse(endpointsPayload()),
    jsonResponse(quotaPayload({ remaining: 499 })),
  ]);
  const clock = fakeClock();
  const model = await makeModel({ fetchImpl, clock });
  assert.equal(await model.postcheck(), 499);
  assert.equal(calls.length, 3);
  assert.equal(calls[2]?.url, KEY_URL);
  await assert.rejects(() => model.postcheck(), /single-use|already/, 'a second postcheck is refused without a fetch');
  assert.equal(calls.length, 3);

  const lockedSetup = fakeFetch([
    jsonResponse(quotaPayload({ remaining: 500 })),
    jsonResponse(endpointsPayload()),
    async () => new Response('boom', { status: 500 }),
  ]);
  const lockedModel = await makeModel({ fetchImpl: lockedSetup.fetchImpl, clock: fakeClock() });
  await assert.rejects(() => decideTurn(lockedModel));
  await assert.rejects(() => lockedModel.postcheck(), /locked/);
  assert.equal(lockedSetup.calls.length, 3, 'a locked adapter performs no postcheck fetch');
});

test('postcheck: a failed postcheck locks out later inferences', async () => {
  for (const [name, handler] of [
    ['http 429', async () => new Response('rate limited', { status: 429 })],
    ['network failure', async (): Promise<Response> => { throw new Error('fetch failed'); }],
    ['untrusted quota payload', jsonResponse(quotaPayload({ remaining: 'many' }))],
  ] as const) {
    const { fetchImpl, calls } = fakeFetch([
      jsonResponse(quotaPayload({ remaining: 500 })),
      jsonResponse(endpointsPayload()),
      handler,
    ]);
    const model = await makeModel({ fetchImpl, clock: fakeClock() });
    await assert.rejects(() => model.postcheck(), OpenRouterError, name);
    const after = calls.length;
    await assert.rejects(() => decideTurn(model), /locked/, name);
    assert.equal(calls.length, after, `${name}: after a failed postcheck the adapter makes zero inference fetches`);
  }
});

// --- Version pinning, replay integration, dedupe ------------------------------

test('version: v2 protocol, r2 rules, base model (never a snapshot), pinned provider', async () => {
  const { model } = await wiredModel();
  assert.equal(model.version, buildOpenRouterVersion(PROVIDER, ALLOWED));
  assert.equal(model.version, 'or-proto-v2.r2.Perplexity.perplexity-pplx-decider-v1.3');
  assert.ok(model.version.includes(OPENROUTER_ADAPTER_PROTOCOL_VERSION));
  assert.ok(model.version.includes(OPENROUTER_RULE_VERSION));
  assert.ok(/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(model.version));
  assert.ok(model.version.length <= 64);
  assert.notEqual(buildOpenRouterVersion('Other', ALLOWED), model.version, 'a different pinned provider changes the version');
  // A pre-decisions-protocol record (v1/r1) must never dedupe against v2/r2.
  assert.notEqual('or-proto-v1.r1.Perplexity.perplexity-pplx-decider-v1.3-free', model.version);
});

test('integration: a timeout while reading the response body locks the next judgment with zero new fetches', async () => {
  resetSeq();
  const events = [
    ev('judgment.recorded', { kind: 'task_input', text: 'fix the bug' }),
    ev('node.started', { step: 1 }, { node_id: 'turn-1' }),
    ev('tool.result', { name: 'write', call_id: 'c1', is_error: false, text: 'wrote hunk' }),
    ev('node.succeeded', { output: 'patched it, done' }, { node_id: 'turn-1' }),
  ];
  const { root, out } = makeSnapshot(events);
  const hangingBody: OpenRouterFetchResponse = {
    ok: true,
    status: 200,
    json: () => new Promise<unknown>(() => {}), // headers arrived, body never settles
  };
  const { fetchImpl, calls } = fakeFetch([
    jsonResponse(quotaPayload({ remaining: 500 })),
    jsonResponse(endpointsPayload()),
    async () => hangingBody,
  ]);
  const clock = fakeClock();
  const model = await makeModel({ fetchImpl, clock });
  const summary = await runReplay({ snapshotRoot: root, runId: TEST_RUN, outDir: out, model, timeoutMs: 40 });
  assert.ok(summary.errors >= 1, 'the hanging body times out as an error and the replay continues');
  assert.equal(calls.length, 3, 'the timed-out body read is the only inference request sent');
  await assert.rejects(() => decideTurn(model), /locked/, 'a later decide fails immediately');
  assert.equal(calls.length, 3, 'the locked adapter makes zero further fetches');
});

test('integration: adapter drives replay with pinned version and replays dedupe with zero new fetches', async () => {
  resetSeq();
  const events = [
    ev('judgment.recorded', { kind: 'task_input', text: 'fix the bug' }),
    ev('node.started', { step: 1 }, { node_id: 'turn-1' }),
    ev('tool.result', { name: 'write', call_id: 'c1', is_error: false, text: 'wrote hunk' }),
    ev('node.succeeded', { output: 'patched it, done' }, { node_id: 'turn-1' }),
  ];
  const { root, out } = makeSnapshot(events);
  const respond = (judgment: 'turn-outcome' | 'completion-evidence', value: string) => {
    const values = valuesFor(judgment);
    return inferencePayload(answersOf(values, Object.fromEntries(values.map((v) => [v, v === value ? 0.9 : 0.01]))));
  };
  const stagnation = inferencePayload(answersOf(valuesFor('progress-stagnation'), { progress: 0.01, stagnated: 0.01, unknown: 0.9 }));
  const { fetchImpl, calls } = fakeFetch([
    jsonResponse(quotaPayload({ remaining: 500 })),
    jsonResponse(endpointsPayload()),
    jsonResponse(respond('turn-outcome', 'completed')),
    jsonResponse(respond('completion-evidence', 'supported')),
    jsonResponse(stagnation),
  ]);
  const model = await makeModel({ fetchImpl });
  const summary = await runReplay({ snapshotRoot: root, runId: TEST_RUN, outDir: out, model });
  assert.equal(summary.written, 3);
  const records = readDecisions(out);
  assert.deepEqual(records.map((r) => r.value).sort(), ['completed', 'supported', 'unknown'].sort());
  assert.ok(records.every((r) => r.model_version === model.version && r.refs.length === 0));
  const afterFirst = calls.length;
  const second = await runReplay({ snapshotRoot: root, runId: TEST_RUN, outDir: out, model });
  assert.equal(second.written, 0);
  assert.equal(second.duplicates, 3);
  assert.equal(calls.length, afterFirst, 'a deduped replay makes zero new fetches');
});

// --- CLI: explicit enablement and pre-network parameter validation ------------

function runCli(args: string[], home: string) {
  return spawnSync(process.execPath, ['scripts/decision-replay.ts', ...args], {
    encoding: 'utf8',
    env: { ...process.env, HOME: home },
  });
}

function emptyHome() {
  return mkdtempSync(join(tmpdir(), 'decision-no-auth-'));
}

test('CLI: unknown model fails with usage before any credential read', () => {
  const home = emptyHome();
  const { root, out } = makeSnapshot([]);
  for (const model of ['openrouter:paid/model', 'bogus', 'openrouter:', '']) {
    const result = runCli(['--snapshot-root', root, '--run', TEST_RUN, '--out', out, '--model', model], home);
    assert.equal(result.status, 2, `${model}: usage exit`);
    assert.match(result.stderr, /not allowed|unknown model|usage/);
    assert.doesNotMatch(result.stderr, /auth\.json/, `${model}: no credential file is touched`);
  }
  assert.equal(readDecisions(out).length, 0, 'no records are written');
});

test('CLI: out-of-range --max-requests and short --timeout-ms fail before any credential read', () => {
  const home = emptyHome();
  const { root, out } = makeSnapshot([]);
  const base = ['--snapshot-root', root, '--run', TEST_RUN, '--out', out, '--model', `openrouter:${ALLOWED}`];
  for (const extra of [['--max-requests', '101'], ['--max-requests', '0'], ['--max-requests', 'abc'], ['--timeout-ms', '9999']]) {
    const result = runCli([...base, ...extra], home);
    assert.equal(result.status, 2, `${extra.join(' ')}: usage exit`);
    assert.doesNotMatch(result.stderr, /auth\.json/, `${extra.join(' ')}: rejected before credential read`);
  }
});

test('CLI: allowed model with missing credential fails cleanly with exit 2 (factory errors are caught)', () => {
  const home = emptyHome();
  const { root, out } = makeSnapshot([]);
  const result = runCli(['--snapshot-root', root, '--run', TEST_RUN, '--out', out, '--model', `openrouter:${ALLOWED}`], home);
  assert.equal(result.status, 2, `missing credential exits 2, not an unhandled rejection: ${result.stderr}`);
  assert.match(result.stderr, /decision-replay: openrouter credential missing/);
  assert.doesNotMatch(result.stderr, /node:internal|UnhandledPromiseRejection|\bat\s/, 'no stack trace leaks into the output');
  assert.doesNotMatch(result.stderr, new RegExp(FAKE_KEY));
  assert.equal(readDecisions(out).length, 0, 'no records are written');
});

test('CLI: default and explicit fake paths run with no credential file present (zero credential reads)', () => {
  resetSeq();
  const events = [
    ev('judgment.recorded', { kind: 'task_input', text: 'fix the bug' }),
    ev('node.started', { step: 1 }, { node_id: 'turn-1' }),
    ev('tool.result', { name: 'write', call_id: 'c1', is_error: false, text: 'wrote hunk' }),
    ev('node.succeeded', { output: 'patched it, done' }, { node_id: 'turn-1' }),
  ];
  const { root, out } = makeSnapshot(events);
  const home = emptyHome();
  const plain = runCli(['--snapshot-root', root, '--run', TEST_RUN, '--out', out], home);
  assert.equal(plain.status, 0, `default fake path runs without credentials: ${plain.stderr}`);
  const parsed = JSON.parse(plain.stdout) as { model: string; written: number };
  assert.equal(parsed.model, 'l0-fake-v1');
  assert.equal(parsed.written, 3);

  const { out: out2 } = makeSnapshot(events);
  const explicit = runCli(['--snapshot-root', root, '--run', TEST_RUN, '--out', out2, '--model', 'fake'], home);
  assert.equal(explicit.status, 0, explicit.stderr);
  assert.equal((JSON.parse(explicit.stdout) as { model: string }).model, 'l0-fake-v1');
});
