// Ten tool calls must not push the original prompt out of resumed history.
import { test } from 'node:test';
import assert from 'node:assert';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createModels, fauxProvider, fauxAssistantMessage, fauxText, fauxToolCall } from '@earendil-works/pi-ai';
import { openSession, visibleHistoryItems, historyFromConversation } from '../../src/harness/session.ts';

function fauxModels() {
  const faux = fauxProvider({});
  const models = createModels();
  models.setProvider(faux.provider);
  const m = faux.getModel();
  return { faux, models, model: { provider: m.provider, modelId: m.id } };
}

test('visibleHistoryItems keeps the prompt and final answer through tool rounds', () => {
  // Oldest-first raw entries for one user prompt, ten tool rounds
  // (assistant + toolResult each) and the final answer: 22 raw rows.
  const entries: any[] = [{ data: { text: '请读十份文件' }, model: [] }];
  for (let i = 0; i < 10; i++) {
    entries.push({
      model: [{ role: 'assistant', content: [
        { type: 'text', text: `【目的】核对第${i}份` },
        { type: 'toolCall', id: `c${i}`, name: 'ls', arguments: { path: '.' } },
      ] }],
    });
    entries.push({
      model: [{ role: 'toolResult', toolCallId: `c${i}`, toolName: 'ls', isError: false, content: [{ type: 'text', text: 'ok' }] }],
    });
  }
  entries.push({ model: [{ role: 'assistant', content: [{ type: 'text', text: 'TEN-FINAL' }] }] });
  const visible = visibleHistoryItems(entries);
  assert.deepEqual(visible.map((v) => [v.role, v.text]), [['user', '请读十份文件'], ['assistant', 'TEN-FINAL']]);
});

test('history paging collects visible messages beyond a raw page of tool rounds', async () => {
  const raw: any[] = [];
  raw.push({ id: 'e01', data: { text: '原始提问-729' }, model: [] });
  for (let i = 0; i < 10; i++) {
    raw.push({ id: `e1${i}`, model: [{ role: 'assistant', content: [{ type: 'toolCall', id: `c${i}`, name: 'ls', arguments: {} }] }] });
    raw.push({ id: `e2${i}`, model: [{ role: 'toolResult', toolCallId: `c${i}`, toolName: 'ls', isError: false, content: [{ type: 'text', text: 'ok' }] }] });
  }
  raw.push({ id: 'e99', model: [{ role: 'assistant', content: [{ type: 'text', text: '终答-729' }] }] });
  const desc = [...raw].reverse();
  // The mock pages at five rows like a real store would, whatever
  // limit the caller asks for: with a single 100-row page the
  // cursor would never move and no cross-page read is exercised.
  let reads = 0;
  const conv = {
    entries: async (_order: any, _limit: number, cursor: any) => {
      reads++;
      const start = cursor == null ? 0 : Number(cursor);
      const items = desc.slice(start, start + 5);
      const next = start + items.length < desc.length ? String(start + items.length) : undefined;
      return { items, next };
    },
  };
  const hist = await historyFromConversation(conv, 12);
  assert.ok(reads > 1, `collecting the prompt must page across raw entries, got ${reads} read(s)`);
  assert.deepEqual(hist.map((h) => [h.role, h.text]), [['user', '原始提问-729'], ['assistant', '终答-729']], `visible history must come back oldest first: ${JSON.stringify(hist)}`);
});

test('ten tool calls in a real session still resume the prompt and final answer', async () => {
  const { faux, models, model } = fauxModels();
  faux.setResponses([
    ...Array.from({ length: 10 }, (_, i) => fauxAssistantMessage(
      [fauxText(`【目的】核对第${i}份`), fauxToolCall('ls', { path: '.' }, { id: `t${i}` })],
      { stopReason: 'toolUse' },
    )),
    fauxAssistantMessage([fauxText('HISTORY-FINAL-729')]),
  ]);
  const home = mkdtempSync(join(tmpdir(), 'hist-'));
  const s = await openSession({ home, cwd: '/tmp', models, model });
  try {
    const r = await s.ask('请读十份文件-729');
    assert.equal(r.status, 'ok');
    const hist = await s.history(12);
    assert.ok(hist.some((h) => h.role === 'user' && h.text.includes('请读十份文件-729')), `prompt missing: ${JSON.stringify(hist)}`);
    assert.ok(hist.some((h) => h.role === 'assistant' && h.text.includes('HISTORY-FINAL-729')), `final missing: ${JSON.stringify(hist)}`);
    assert.ok(!hist.some((h) => h.text.includes('核对第')), 'purpose lines stay out of history');
  } finally {
    await s.close();
  }
});
