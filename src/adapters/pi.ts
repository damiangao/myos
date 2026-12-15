/**
 * pi JSON event stream to MYOS events (spec/adapter-pi.md §3).
 * Pure function: consume JSONL records, produce MYOS events without seq.
 *
 * Two hard rules:
 * - Only `agent_settled` ends a run; after `agent_end` pi may still retry, compact, or follow up.
 * - Tokens are facts, money is arithmetic. Only tokens are taken here; the profile prices them.
 */
import type { EventType } from '../store/events.ts';

export interface PiUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning: number;
  totalTokens: number;
  costReported?: number;
}

export interface MappedEvent {
  type: EventType;
  node_id?: string;
  payload: Record<string, unknown>;
}

interface PiRec { type: string; [k: string]: any }

function usageOf(m: any): PiUsage | undefined {
  const u = m?.usage;
  if (!u) return undefined;
  return {
    input: u.input ?? 0,
    output: u.output ?? 0,
    cacheRead: u.cacheRead ?? 0,
    cacheWrite: u.cacheWrite ?? 0,
    reasoning: u.reasoning ?? 0,
    totalTokens: u.totalTokens ?? 0,
    costReported: u.cost?.total,
  };
}

export function mapPiStream(records: PiRec[]): { events: MappedEvent[]; usage: PiUsage[] } {
  const events: MappedEvent[] = [];
  const usages: PiUsage[] = [];
  let turn = 0;
  let settled = false;
  let seenUser = false;

  for (const r of records) {
    switch (r.type) {
      case 'session':
        events.push({ type: 'run.started', payload: { pi_session: r.id, cwd: r.cwd, pi_version: r.version } });
        break;

      case 'turn_start':
        turn += 1;
        break;

      case 'message_start': {
        const m = r.message ?? {};
        if (m.role === 'user') {
          // The first user message is the task input; later ones are interruptions, regardless of turn numbering
          const kind = seenUser ? 'injection' : 'task_input';
          seenUser = true;
          events.push({
            type: 'judgment.recorded',
            payload: { kind, after_turn: Math.max(turn - 1, 0), text: String(m.content ?? '') },
          });
        } else if (m.role === 'assistant') {
          events.push({ type: 'node.started', node_id: `turn-${turn}`, payload: { turn } });
        }
        break;
      }

      case 'message_end': {
        const m = r.message ?? {};
        if (m.role === 'assistant') {
          const u = usageOf(m);
          if (u) usages.push(u);
          events.push({
            type: 'node.succeeded',
            node_id: `turn-${turn}`,
            payload: {
              output: m.content,
              stop_reason: m.stopReason,
              model: m.model,
              provider: m.provider,
              response_id: m.responseId,
              usage: u ?? null,
            },
          });
        } else if (m.role === 'tool') {
          events.push({
            type: 'node.succeeded',
            node_id: `turn-${turn}`,
            payload: { tool: m.toolName, tool_call_id: m.toolCallId, is_error: m.isError ?? false },
          });
        }
        break;
      }

      case 'agent_settled':
        settled = true;
        events.push({ type: 'run.finished', payload: { status: r.aborted ? 'aborted' : 'ok', turns: turn } });
        break;

      default:
        break; // message_update / agent_start / agent_end / turn_end are not recorded
    }
  }

  // Defensive: a truncated stream never emits agent_settled
  if (!settled) {
    events.push({ type: 'run.finished', payload: { status: 'truncated', turns: turn, note: '未见 agent_settled' } });
  }
  return { events, usage: usages };
}

/** Split strictly on LF (pi's docs say readline is unusable: it treats U+2028/U+2029 as line breaks) */
export function splitJsonl(text: string): PiRec[] {
  return text
    .split('\n')
    .map((l) => l.replace(/\r$/, ''))
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as PiRec);
}
