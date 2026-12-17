/**
 * 单条消息回查的路径形状。
 *
 * 线上事故：事件流只给 messageId，正文必须回查；而 `message()` 用的是
 * `/accounts/{a}/threads/{t}/messages/{id}` —— 这个路径对每条消息都 404。
 * 于是每条 inbound 消息都在 `accept()` 之前被丢掉：面板「在线」、归档目录空的、
 * 一条都不回，事件统计里只有 received 在涨，dispatched 永远是 0。
 *
 * 正确的端点是账号级 `/accounts/{a}/messages/{id}`（同目录的 media / recall
 * 也都是账号级）。这里把路径锁死，避免下一次重构又改回 thread 级。
 */
import assert from 'node:assert/strict';
import test from 'node:test';

const BASE = 'http://127.0.0.1:6174/v1';
const ACCOUNT = 'account-4014765271748830014';

function json(status, body) {
  return new Response(body === undefined ? '' : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

async function makeClient(fetcher) {
  const { WechatClient } = await import('../lib/wechat-client.mjs');
  return new WechatClient({ baseUrl: BASE, token: 'a'.repeat(64), accountId: ACCOUNT }, fetcher);
}

test('回查单条消息走账号级路径，不经过 thread', async () => {
  const calls = [];
  const client = await makeClient(async (url) => {
    calls.push(String(url));
    return json(200, { id: 'msg_abc', body: '你好', threadId: 't1', senderId: 'lijiancheng1992' });
  });
  const message = await client.message('t1', 'msg_abc');
  assert.equal(message.body, '你好');
  assert.equal(calls.length, 1, '账号级路径可用时不该先打 thread 级');
  assert.equal(calls[0], `${BASE}/accounts/${ACCOUNT}/messages/msg_abc`);
});

test('messageId 里的 base64 特殊字符会被转义', async () => {
  const calls = [];
  const client = await makeClient(async (url) => {
    calls.push(String(url));
    return json(200, { id: 'x' });
  });
  // 真实 id 长这样：msg_<base64>，base64 里带 + / =
  await client.message('t1', 'msg_a+b/c==');
  assert.ok(calls[0].endsWith('/messages/msg_a%2Bb%2Fc%3D%3D'), calls[0]);
});

test('账号级 404 时回退到 thread 级（兼容老守护进程）', async () => {
  const calls = [];
  const client = await makeClient(async (url) => {
    calls.push(String(url));
    if (String(url).includes('/threads/')) return json(200, { id: 'msg_old', body: '旧版' });
    return json(404, { error: { code: 'not_found' } });
  });
  const message = await client.message('t1', 'msg_old');
  assert.equal(message.body, '旧版');
  assert.equal(calls.length, 2);
  assert.ok(calls[1].endsWith(`/threads/t1/messages/msg_old`), calls[1]);
});

test('两次都失败时抛出原始 404，而不是静默返回空', async () => {
  const client = await makeClient(async () => json(404, {}));
  await assert.rejects(() => client.message('t1', 'msg_missing'), (error) => {
    assert.equal(error.status, 404);
    return true;
  });
});

test('标为已读走 /threads/{t}/read-state，并带 expectedVersion', async () => {
  const calls = [];
  const client = await makeClient(async (url, init) => {
    calls.push({ url: String(url), method: init?.method, body: init?.body });
    return json(200, { ok: true });
  });
  await client.markRead('t1', 'v-42');
  assert.equal(calls[0].url, `${BASE}/accounts/${ACCOUNT}/threads/t1/read-state`);
  assert.equal(calls[0].method, 'POST');
  assert.deepEqual(JSON.parse(calls[0].body), { expectedVersion: 'v-42' });
  // 文档把 expectedVersion 定为必填：没有版本号也要带字段，不能发空 body。
  await client.markRead('t1', undefined);
  assert.deepEqual(JSON.parse(calls[1].body), { expectedVersion: '' });
});

test('改群名片走 /groups/{g}/my-name', async () => {
  const calls = [];
  const client = await makeClient(async (url, init) => {
    calls.push({ url: String(url), body: init?.body });
    return json(200, { ok: true });
  });
  await client.setMyGroupName('246386250@chatroom', '小助手');
  assert.equal(calls[0].url, `${BASE}/accounts/${ACCOUNT}/groups/246386250%40chatroom/my-name`);
  assert.deepEqual(JSON.parse(calls[0].body), { name: '小助手' });
});
