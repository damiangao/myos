// mocks: model (faux provider, one instance per tier)
// proves: recipe nodes drive the harness, run in dependency order and resolve tiers
import { test } from 'node:test';
import assert from 'node:assert';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createModels, fauxProvider, fauxAssistantMessage, fauxText } from '@earendil-works/pi-ai';
import { parseRecipe } from '../../src/core/parse.ts';
import { EventStore } from '../../src/store/events.ts';
import { runRecipe } from '../../src/runtime/run.ts';
import '../../src/runtime/agent-impl.ts';
import type { AgentRuntime } from '../../src/runtime/agent-impl.ts';
import type { Profile } from '../../src/harness/profile.ts';

function stub() {
  const faux = fauxProvider({});
  const models = createModels();
  models.setProvider(faux.provider);
  const m = JSON.parse(JSON.stringify(faux.getModel())) as { provider: string; id: string };
  const ref = { provider: m.provider, model: m.id };
  const profile = { profile: 1, id: 't', tiers: { weak: ref, strong: ref, local: null }, judge: ref } as unknown as Profile;
  return { faux, models, profile };
}

const src = [
  'recipe: 1',
  'id: agentic',
  'harness: { tier: weak }',
  'state:',
  '  request: { type: text }',
  '  plan:    { type: text }',
  '  final:   { type: text }',
  'nodes:',
  '  - id: plan',
  '    uses: agent.session@1',
  '    tier: strong',
  '    with: { prompt: "给这个需求列一步计划：${request}" }',
  '    outputs: [plan]',
  '  - id: exec',
  '    uses: agent.session@1',
  '    with: { prompt: "按计划执行：${plan}" }',
  '    outputs: [final]',
  'asserts: { rubric: demo@1 }',
  'out: { final: "${final}" }',
  '',
].join('\n');

test('两个 agent 节点按顺序跑通', async () => {
  const { faux, models, profile } = stub();
  faux.setResponses([
    fauxAssistantMessage([fauxText('计划：先读代码')]),
    fauxAssistantMessage([fauxText('执行完成')]),
  ]);
  const home = mkdtempSync(join(tmpdir(), 'myos-rh-'));
  const recipe = parseRecipe(src);
  const store = new EventStore(home);
  const runtime: AgentRuntime = { models, profile, home, cwd: home };

  const r1 = await runRecipe(recipe, { request: '加个分页' }, store, { runtime });
  assert.equal(r1.status, 'ok', JSON.stringify(r1.events.map((e) => [e.type, e.payload])));

  const ran = r1.events.filter((e) => e.type === 'node.succeeded').map((e) => e.node_id);
  assert.deepEqual(ran, ['plan', 'exec']);
  assert.equal(r1.out.final, '执行完成');
});
