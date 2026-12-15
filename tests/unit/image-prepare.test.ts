// Image scaling uses pi-durable's Photon implementation, not ours
import { test } from 'node:test';
import assert from 'node:assert';
import { deflateSync } from 'node:zlib';
import { createNodePhotonImages } from '@earendil-works/pi-durable/images/node';
import { imageLimits } from '@earendil-works/pi-durable/tools';
import { getBuiltinModel } from '@earendil-works/pi-ai/providers/all';

function png(w: number, h: number): Uint8Array {
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const o = y * (w * 3 + 1) + 1 + x * 3;
    raw[o] = x % 256; raw[o + 1] = y % 256; raw[o + 2] = 128;
  }
  const crc = (b: Buffer) => { let c = ~0; for (const x of b) { c ^= x; for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1)); } return ~c >>> 0; };
  const chunk = (t: string, d: Buffer) => { const len = Buffer.alloc(4); len.writeUInt32BE(d.length); const td = Buffer.concat([Buffer.from(t), d]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([len, td, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  return new Uint8Array(Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]));
}

test('超过宽度限制的图会被缩到限制内', async () => {
  const p = await createNodePhotonImages({ worker: false });
  const limits = imageLimits(getBuiltinModel('deepseek', 'deepseek-flash'));
  const out = await p.prepare(png(3000, 2000), 'image/png', limits);
  assert.ok(out, '应该能解码');
  assert.ok(out!.resized, '应该发生缩放');
  assert.ok(out!.resized!.to.width <= limits.maxWidth, `宽度仍超限：${out!.resized!.to.width}`);
});
