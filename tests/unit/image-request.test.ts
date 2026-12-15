// Images really reach the model request as image content (faux captures the context)
import { test } from 'node:test';
import assert from 'node:assert';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createModels, fauxProvider, fauxAssistantMessage, fauxText } from '@earendil-works/pi-ai';
import { openSession } from '../../src/harness/session.ts';
import { expandMentions } from '../../src/harness/mentions.ts';

test('图片随消息发给模型', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'img-'));
  writeFileSync(join(cwd, 'a.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]));
  const mention = await expandMentions('看这张 @a.png', cwd);
  assert.equal(mention.images.length, 1);

  let seen: any;
  const faux = fauxProvider({ api: 'anthropic-messages' });
  const models = createModels(); models.setProvider(faux.provider);
  const m = faux.getModel();
  faux.setResponses([(context) => { seen = context; return fauxAssistantMessage([fauxText('ok')]); }]);

  const s = await openSession({ home: mkdtempSync(join(tmpdir(), 'img-h-')), cwd, models, model: { provider: m.provider, modelId: m.id } });
  await s.ask(mention.text, { images: mention.images });
  await s.close();

  const blocks = (seen?.messages ?? []).flatMap((msg: any) => (Array.isArray(msg.content) ? msg.content : []));
  assert.ok(blocks.some((b: any) => b.type === 'image' && b.mimeType === 'image/png'), `请求里没有图片块：${JSON.stringify(blocks).slice(0, 200)}`);
});
