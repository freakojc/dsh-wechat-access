/**
 * 回复分段：默认「一条说完」，最多 6 个气泡。
 *
 * 用户反馈：「分段太细了 会发一大堆」。旧实现默认按「逗号 + 换行」切、最多 8 段，
 * 于是「在呢，刚忙完」也会刷成三个气泡。现在装得下就一条，
 * 超过 maxChars 才切，并且每段都不超过 maxChars、总段数不超过 maxSegments。
 */
import assert from 'node:assert/strict';
import test from 'node:test';

const { splitSegments } = await import(new URL('../lib/runtime.mjs', import.meta.url).href);

const width = (text) => [...text].length;

test('短句即使带逗号和换行，也只发一条', () => {
  const text = '在呢，刚忙完，怎么了\n你之前问的长沙天气查到了';
  assert.deepEqual(splitSegments(text, 2000, 6), [text]);
});

test('刚好超过 maxChars 才拆，且不超过条数上限', () => {
  const text = '句子一。'.repeat(30) + '句子二。'.repeat(30);  // 240 字
  const out = splitSegments(text, 100, 6);
  assert.ok(out.length >= 2 && out.length <= 6, `实际 ${out.length} 条`);
  for (const part of out) assert.ok(width(part) <= 100, `单条超限: ${width(part)}`);
});

test('长回复压到 6 条以内，内容基本不丢', () => {
  const text = Array.from({ length: 60 }, (_, i) => `第${i}条结论，数据来自接口。`).join('\n');
  const out = splitSegments(text, 200, 6);
  assert.ok(out.length <= 6, `条数 ${out.length} 超过上限`);
  for (const part of out) assert.ok(width(part) <= 200, `单条超限: ${width(part)}`);
  // 只有总量超过 6×200 才允许出现省略号截断
  const joined = out.join('');
  assert.ok(joined.includes('第0条') && joined.includes('第59条') || joined.includes('…'),
    '要么内容都在，要么明确以省略号收尾');
});

test('maxSegments=1 时只发一条（超出部分截断而不是刷屏）', () => {
  const text = Array.from({ length: 40 }, (_, i) => `内容${i}。`).join('');
  const out = splitSegments(text, 100, 1);
  assert.equal(out.length, 1);
  assert.ok(width(out[0]) <= 100);
});

test('逗号拆分只在显式打开时生效', () => {
  const text = '第一段内容'.repeat(20) + '，第二段内容'.repeat(20);   // 240 字 > maxChars
  const merged = splitSegments(text, 100, 6, { commaSplit: false });
  const chopped = splitSegments(text, 100, 6, { commaSplit: true });
  assert.ok(chopped.length >= merged.length, '打开逗号拆分应当切得更碎');
  for (const part of chopped) assert.ok(width(part) <= 100);
});

test('代码块整体保留，不被分段切开', () => {
  const code = '```js\nconst a = 1;\nconst b = 2;\n```';
  const text = '说明一。'.repeat(30) + '\n' + code + '\n' + '说明二。'.repeat(30);
  const out = splitSegments(text, 120, 6, { commaSplit: true });
  const joined = out.join('\n');
  assert.ok(joined.includes('const a = 1;\nconst b = 2;'), '代码块内部不能被拆开');
});

test('空文本返回空数组，不会发出空气泡', () => {
  assert.deepEqual(splitSegments('   \n  ', 2000, 6), []);
  assert.deepEqual(splitSegments(null, 2000, 6), []);
});
