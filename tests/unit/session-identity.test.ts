// Session identity: public hash mapped to an internal conversation number; fork parentage is correct
import { test } from 'node:test';
import assert from 'node:assert';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createModels, fauxProvider, fauxAssistantMessage, fauxText } from '@earendil-works/pi-ai';
import { openSession } from '../../src/harness/session.ts';
import { findSession, listSessionInfo } from '../../src/harness/home.ts';

test('分叉产生新会话，父子关系与历史都正确', async () => {
  const faux = fauxProvider({});
  const models = createModels(); models.setProvider(faux.provider);
  const m = faux.getModel();
  faux.setResponses([fauxAssistantMessage([fauxText('答一')]), fauxAssistantMessage([fauxText('答二')])]);
  const home = mkdtempSync(join(tmpdir(), 'ident-'));
  const s = await openSession({ home, cwd: '/tmp', models, model: { provider: m.provider, modelId: m.id } });
  await s.ask('问题一'); await s.ask('问题二');
  const parent = s.id;
  const child = await s.forkAt();
  assert.notEqual(child, parent);
  assert.equal(findSession(home, child)!.parent, parent);
  assert.deepEqual(listSessionInfo(home).map((x) => x.id).sort(), [child, parent].sort());
  await s.close();

  const c = await openSession({ home, cwd: '/tmp', models, model: { provider: m.provider, modelId: m.id }, id: child });
  const hist = (await c.history(10)).map((x) => x.text);
  assert.ok(hist.includes('问题一'), `分叉里应带父会话历史：${hist.join('|')}`);
  await c.close();
});
