// Footer: pi's fields and order, width computed with pi-tui helpers
import { test } from 'node:test';
import assert from 'node:assert';
import { formatTokens, usageParts, renderFooter } from '../../src/tui/footer.ts';
import { visibleWidth } from '@earendil-works/pi-tui';

const usage = { input: 12000, output: 400, cacheRead: 8000, cacheWrite: 0, cost: 0.0288, contextTokens: 20400, contextWindow: 272000, autoCompact: true };
const dim = (s: string) => s;

test('formatTokens 与 pi 的分档一致', () => {
  assert.equal(formatTokens(999), '999');
  assert.equal(formatTokens(1200), '1.2k');
  assert.equal(formatTokens(12000), '12k');
  assert.equal(formatTokens(1200000), '1.2M');
});

test('统计段字段顺序照 pi：↑↓R W CH $ 上下文', () => {
  assert.deepEqual(usageParts(usage), ['↑12k', '↓400', 'R8.0k', 'CH100.0%', '$0.0288', '8%/272k (auto)']);
});

test('成本为 0 时不显示 $（与 pi 一致）', () => {
  const parts = usageParts({ ...usage, cost: 0 });
  assert.ok(!parts.some((p) => p.startsWith('$')));
});

test('两行布局：上行目录，下行右对齐模型', () => {
  const [pwd, stats] = renderFooter({ pwd: '~/proj', usage, model: '(deepseek) deepseek-flash • max', width: 80, dim });
  assert.equal(pwd, '~/proj');
  assert.ok(stats.startsWith('↑12k'), stats);
  assert.ok(stats.endsWith('max'), stats);
  assert.equal(visibleWidth(stats), 80, '要铺满宽度才能右对齐（按可见宽度算，不是字节长度）');
});

test('宽度不够时截断而不是折行', () => {
  const [, stats] = renderFooter({ pwd: '~/very/long/path/that/keeps/going', usage, model: '(deepseek) deepseek-flash • max', width: 40, dim });
  assert.ok(visibleWidth(stats) <= 40, `超宽了：${visibleWidth(stats)}`);
});

// A custom Component must implement invalidate: TuiMainScreen calls it on root components when the terminal resizes
test('Footer 实现完整的 Component 接口（render + invalidate）', async () => {
  const { Footer } = await import('../../src/tui/footer.ts');
  const f = new Footer((s) => s);
  assert.equal(typeof f.render, 'function');
  assert.equal(typeof f.invalidate, 'function', '缺 invalidate 会在终端 resize 时崩溃');
  f.invalidate();
  assert.deepEqual(f.render(80), [], '还没数据时渲染空');
});
