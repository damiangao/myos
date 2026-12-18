/**
 * OTLP/HTTP export (spec/deps.md §2.2).
 *
 * Why neither @langfuse/* nor @opentelemetry/* is installed:
 * 1. The design is "no vendor SDK, export OTLP": Langfuse, Jaeger and Phoenix all accept it.
 * 2. Twenty fewer dependencies, matching "zero native deps, runs out of the box".
 *
 * Three hard rules (deps.md §3):
 * - Side channel: a failed export never throws, retries or blocks the run.
 * - Creates no data: everything in the backend rebuilds from the local event stream.
 * - No content by default: lengths and hashes only, unless MYOS_OTEL_CONTENT=1.
 */
import { createHash } from 'node:crypto';
import type { Event } from '../store/events.ts';

export interface OtlpConfig {
  endpoint: string;          // must end with /v1/traces
  headers: Record<string, string>;
  serviceName: string;
  /** Whether prompt and output text are sent as attributes (default no) */
  sendContent?: boolean;
  timeoutMs?: number;
}

/** Self-check: undefined when the config looks usable, otherwise one plain sentence (for doctor and startup) */
export function configProblem(cfg: OtlpConfig): string | undefined {
  if (!cfg.endpoint.endsWith('/v1/traces')) return '端点必须以 /v1/traces 结尾';
  const empty = Object.entries(cfg.headers).filter(([, v]) => !v).map(([k]) => k);
  if (empty.length) return `这些 header 的值为空：${empty.join(', ')}（后端会回 400 MissingAuthField）`;
  if (!Object.keys(cfg.headers).length) return '没有任何 OTLP header';
  return undefined;
}

export function configFromEnv(env: NodeJS.ProcessEnv = process.env): OtlpConfig | undefined {
  const endpoint = env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT;
  const rawHeaders = env.OTEL_EXPORTER_OTLP_TRACES_HEADERS;
  if (!endpoint || !rawHeaders) return undefined;
  const headers: Record<string, string> = {};
  for (const pair of rawHeaders.split(',')) {
    const i = pair.indexOf('=');
    if (i <= 0) continue;
    headers[pair.slice(0, i).trim()] = pair.slice(i + 1).trim();
  }
  return {
    endpoint,
    headers,
    serviceName: env.OTEL_SERVICE_NAME ?? 'myos',
    sendContent: env.MYOS_OTEL_CONTENT === '1',
    timeoutMs: Number(env.MYOS_OTEL_TIMEOUT_MS ?? 3000),
  };
}

/** Stable id: identical across resends of the same run/event, so backends can dedupe */
export function hexId(seed: string, bytes: number): string {
  return createHash('sha256').update(seed).digest('hex').slice(0, bytes * 2);
}

const attr = (k: string, v: string | number | boolean) => ({
  key: k,
  value: typeof v === 'number' ? { intValue: String(Math.round(v)) }
    : typeof v === 'boolean' ? { boolValue: v }
    : { stringValue: String(v) },
});

const nanos = (iso: string) => String(Date.parse(iso) * 1_000_000);

/** Map one run's events to a root span plus child spans */
export function buildTracePayload(events: Event[], cfg: OtlpConfig): any {
  const run = events.find((e) => e.type === 'run.started');
  const runId = run?.run_id ?? events[0]?.run_id ?? 'unknown';
  const start = run?.ts ?? events[0]?.ts ?? new Date().toISOString();
  const end = events.filter((e) => e.type === 'run.finished').map((e) => e.ts).pop() ?? start;
  const traceId = hexId(`trace:${runId}`, 16);
  const rootSpanId = hexId(`span:${runId}:root`, 8);

  const startAttrs: any[] = [attr('run.id', runId)];
  const mem = (run?.payload as any)?.memory;
  if (mem) { startAttrs.push(attr('memory.on', Boolean(mem.on))); if (mem.entries !== undefined) startAttrs.push(attr('memory.entries', mem.entries)); }
  const model = (run?.payload as any)?.model;
  if (model) startAttrs.push(attr('gen_ai.request.model', String(model)));

  const rootEvents: any[] = [];
  const childSpans: any[] = [];

  for (const e of events) {
    const p = e.payload as any;
    if (e.type === 'judgment.recorded' && p.kind === 'verdict') {
      rootEvents.push({
        timeUnixNano: nanos(e.ts), name: 'judgment',
        attributes: [attr('judgment.run_id', String(p.target?.run_id ?? '')), ...(cfg.sendContent ? [attr('judgment.text', String(p.text ?? ''))] : [attr('judgment.chars', String(p.text ?? '').length)])],
      });
    }
    if (e.type === 'tool.called') {
      childSpans.push({
        traceId, spanId: hexId(`span:${runId}:tool:${e.seq}`, 8), parentSpanId: rootSpanId,
        name: `tool ${p.name}`, kind: 1,
        startTimeUnixNano: nanos(e.ts), endTimeUnixNano: nanos(e.ts),
        attributes: [
          attr('tool.name', String(p.name ?? '')),
          ...(p.call_id ? [attr('tool.call_id', String(p.call_id))] : []),
          ...(cfg.sendContent && p.args ? [attr('tool.args', String(p.args))] : []),
        ],
      });
    }
    // Results as their own spans: a call with no result in the panel is a call that never finished
    if (e.type === 'tool.result') {
      childSpans.push({
        traceId, spanId: hexId(`span:${runId}:toolresult:${e.seq}`, 8), parentSpanId: rootSpanId,
        name: `tool ${p.name} result`, kind: 1,
        startTimeUnixNano: nanos(e.ts), endTimeUnixNano: nanos(e.ts),
        attributes: [
          attr('tool.name', String(p.name ?? '')),
          ...(p.call_id ? [attr('tool.call_id', String(p.call_id))] : []),
          attr('tool.is_error', Boolean(p.is_error)),
          attr('tool.result.bytes', Number(p.bytes ?? 0)),
          ...(p.blob ? [attr('tool.result.blob', String(p.blob))] : []),
          ...(cfg.sendContent && p.text ? [attr('tool.result.text', String(p.text).slice(0, 4000))] : []),
        ],
      });
    }
    if (e.type === 'node.succeeded') {
      const u = p.usage ?? {};
      childSpans.push({
        traceId, spanId: hexId(`span:${runId}:node:${e.seq}`, 8), parentSpanId: rootSpanId,
        name: `node ${e.node_id ?? '?'}`, kind: 1,
        startTimeUnixNano: nanos(e.ts), endTimeUnixNano: nanos(e.ts),
        attributes: [
          attr('gen_ai.usage.input_tokens', Number(u.input ?? 0)),
          attr('gen_ai.usage.output_tokens', Number(u.output ?? 0)),
          attr('node.id', String(e.node_id ?? '')),
          ...(cfg.sendContent && p.output ? [attr('node.output', String(p.output).slice(0, 4000))] : [attr('node.output.chars', String(p.output ?? '').length)]),
        ],
      });
    }
  }

  const status = (events.find((e) => e.type === 'run.finished')?.payload as any)?.status ?? 'unknown';
  const root = {
    traceId, spanId: rootSpanId, name: `run ${runId}`, kind: 1,
    startTimeUnixNano: nanos(start), endTimeUnixNano: nanos(end),
    attributes: [...startAttrs, attr('run.status', String(status))],
    events: rootEvents,
    status: { code: status === 'ok' ? 1 : 2, message: status === 'ok' ? undefined : String(status) },
  };

  return {
    resourceSpans: [{
      resource: { attributes: [attr('service.name', cfg.serviceName)] },
      scopeSpans: [{ scope: { name: 'myos' }, spans: [root, ...childSpans] }],
    }],
  };
}

/** The traceId of a run in the backend (for panel searches) */
export function traceIdOf(runId: string): string {
  return hexId(`trace:${runId}`, 16);
}

/**
 * Side-channel send: never throws, never blocks the main flow.
 * TLS certificate verification stays ON (Node/undici default): no insecure
 * agent and no NODE_TLS_REJECT_UNAUTHORIZED override anywhere in this path.
 */
export async function exportTraces(events: Event[], cfg: OtlpConfig): Promise<{ ok: boolean; error?: string }> {
  try {
    const body = JSON.stringify(buildTracePayload(events, cfg));
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), cfg.timeoutMs ?? 3000);
    const res = await fetch(cfg.endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...cfg.headers },
      body,
      signal: ctl.signal,
      // Never carry credentials onto a redirect to another origin.
      redirect: 'error',
    });
    clearTimeout(timer);
    if (!res.ok) {
      // The backend explains itself in the body (e.g. MissingAuthField); reporting only "HTTP 400" throws the clue away.
      const detail = await res.text().catch(() => '');
      return { ok: false, error: `HTTP ${res.status}${detail ? ` ${detail.slice(0, 200)}` : ''}` };
    }
    return { ok: true };
  } catch (e) {
    return { ok: false, error: (e as Error).message.slice(0, 200) };
  }
}
