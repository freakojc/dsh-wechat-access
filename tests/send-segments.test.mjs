/**
 * 分段回复的发送与中断。
 *
 * 线上事故：模型一轮跑完，reply 的总超时刚好在**逐条发送的途中**到期，
 * 后半截片段全被 AbortError 砍掉 —— 用户看到「session 里回复是完整的，
 * 微信里只收到前半截」。归档里 6 段发出后突然中断，就是这条链路。
 */
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const LIB = new URL('../lib/', import.meta.url).href;

async function makeRuntime(cfgOverrides = {}) {
  const { WechatRuntime } = await import(LIB + 'runtime.mjs');
  const { normalizeConfig, bootstrapConfig } = await import(LIB + 'config.mjs');
  const dir = await mkdtemp(join(tmpdir(), 'wxa-seg-'));
  const cfg = normalizeConfig(bootstrapConfig({ token: 'a'.repeat(64) }), join(dir, 'config.json'));
  Object.assign(cfg, cfgOverrides);
  const sends = [];
  const runtime = new WechatRuntime(cfg, {
    ctx: {}, createUserMessage: (x) => x,
    logger: { warn() {}, info() {} },
  });
  runtime.send = async (kind, peerId, text, requestId, signal, mentions, gap) => {
    sends.push({ kind, peerId, text, requestId, mentions: mentions ?? [], gap: gap ?? 0 });
    return { message_id: 'x', serverId: 's', sendId: 'x', state: 'accepted' };
  };
  return { runtime, sends, dir, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

const MSG = { kind: 'group', peerId: '246386250@chatroom', senderId: 'lijiancheng1992', messageId: 'm-1' };

test('正常发送：按顺序发出全部片段，首段带 @，后面按节奏留间隔', async () => {
  const { runtime, sends, cleanup } = await makeRuntime();
  try {
    const segs = ['开头一句', '第二条', '第三条'];
    const sent = await runtime.sendReplySegments(MSG, segs, {
      signal: new AbortController().signal, mentionIds: ['lijiancheng1992'],
    });
    assert.equal(sent, 3);
    assert.equal(sends.length, 3);
    assert.equal(sends[0].requestId.endsWith('#0'), true);
    assert.deepEqual(sends[0].mentions, ['lijiancheng1992'], '首段需要 @ 触发者');
    assert.equal(sends[1].mentions.length, 0, '后续片段不用重复 @');
    assert.ok(sends[1].gap > 0, '第二条之后要留节奏间隔');
    assert.equal(sends[0].gap, 0, '第一条不用等');
  } finally { await cleanup(); }
});

test('整轮超时导致 signal 已放弃时，剩下的片段不再发送，并记下丢了多少段', async () => {
  const { runtime, sends, cleanup } = await makeRuntime();
  try {
    const ac = new AbortController();
    ac.abort(); // 模拟：模型/整轮已经把预算耗完
    await assert.rejects(() => runtime.sendReplySegments(MSG, ['a', 'b', 'c', 'd'], { signal: ac.signal }),
      (e) => e.name === 'AbortError' || /aborted/i.test(String(e.message)));
    assert.equal(sends.length, 0, '已放弃的 signal 不该再发出任何一条');
    assert.equal(runtime.droppedSegments, 4, '丢段必须被计数，否则「说一半」完全不可见');
  } finally { await cleanup(); }
});

test('发送到一半失败：已发的不再重发，并只记剩下丢掉的段数', async () => {
  const { runtime, sends, cleanup } = await makeRuntime();
  try {
    runtime.send = async (kind, peerId, text, requestId) => {
      sends.push({ requestId, text });
      if (sends.length === 2) throw new Error('HTTP 429');
      return { state: 'accepted', message_id: 'x', serverId: 's', sendId: 'x' };
    };
    await assert.rejects(() => runtime.sendReplySegments(MSG, ['一', '二', '三', '四'], {
      signal: new AbortController().signal,
    }));
    assert.equal(sends.length, 2, '第二次调用就失败了');
    // 第 1 段送达；第 2 段是「尝试后失败」，没送达 —— 未送达的是 2/3/4 共 3 段。
    assert.equal(runtime.droppedSegments, 3, '按「未送达」计数，而不是按「未尝试」');
  } finally { await cleanup(); }
});
