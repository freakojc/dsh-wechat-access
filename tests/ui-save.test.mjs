/**
 * 面板保存 / 会话列表 / 微信 ID 形状的回归测试。
 *
 * 这一批来自一次真实排障：装好插件、token 填对、面板显示「在线」，
 * 但私聊一条都不回，归档目录是空的，点「保存」还会报
 * `Cannot read properties of undefined (reading 'intervalMs')`。
 *
 * 三个原因都在这里锁住：
 *   1. normalizeConfig 曾经不产出 poll，而保存接口直接读
 *      normalized.poll.intervalMs → 每次保存都 500（文件其实已写盘，
 *      热更新却全部中断）。
 *   2. 白名单比对的是会话 ID（username / wxid），不是微信号 alias；
 *      填错时消息在归档之前就被丢掉，界面上看不出任何异常。
 *   3. QQ 时代残留的 /^\d{5,12}$/ 校验把微信 ID 全部判为非法。
 */
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const TOKEN = 'a94a324386cbdfd1160d62ffe4b84a4af7dc8b81b2ecffad02f7d022aa01c789';
const PEER = 'lijiancheng1992';      // 会话 ID（username）
const ALIAS = 'freakojc';            // 对方对外可见的微信号
const GROUP = '246386250@chatroom';

function fakeReq({ method = 'POST', body, remoteAddress = '127.0.0.1', host = '127.0.0.1:56744' }) {
  const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body), 'utf8')];
  return {
    method,
    socket: { remoteAddress },
    headers: { host, origin: `http://${host}` },
    async *[Symbol.asyncIterator]() { for (const chunk of chunks) yield chunk; },
  };
}

async function openRoutes({ configPath, runtime, uiModule = '../lib/ui.mjs' }) {
  const { registerUi } = await import(uiModule);
  const routes = new Map();
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    get: (name) => (name === 'webServer'
      ? { register: (route) => { routes.set(route.path, route.handler); return () => {}; } }
      : undefined),
  };
  const dispose = registerUi(ctx, runtime, configPath);
  const call = async (path, options = {}) => {
    let status = 0;
    let text = '';
    await routes.get(path)(
      fakeReq({ path, ...options }),
      { writeHead: (code) => { status = code; }, end: (payload) => { text = String(payload ?? ''); } },
    );
    return { status, json: JSON.parse(text || '{}') };
  };
  return { call, dispose, registerUi };
}

async function tempConfig({ withFile = false } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'wxa-save-'));
  const configPath = join(dir, 'config.json');
  if (withFile) {
    const { bootstrapConfig } = await import('../lib/config.mjs');
    const raw = bootstrapConfig({ ownerIds: [], token: TOKEN, baseUrl: 'http://127.0.0.1:6174/v1' });
    await writeFile(configPath, JSON.stringify(raw, null, 2) + '\n', 'utf8');
  }
  return { dir, configPath };
}

/** 一个够用的假 runtime：只覆盖保存接口会碰到的字段。 */
function fakeRuntime(configPath) {
  const state = { armPollTimerCalls: 0, dropSessionsCalls: 0, hotConfigCalls: 0 };
  const runtime = {
    connected: true,
    config: null,
    logger: { info() {}, warn() {} },
    store: null,
    client: {
      accountId: 'account-4014765271748830014',
      async threads() { return { items: [{ id: PEER, kind: 'direct', displayName: '大表哥' }] }; },
      async groups() { return { items: [{ id: GROUP, displayName: '家人群' }] }; },
    },
    applyHotConfig: async () => { state.hotConfigCalls += 1; },
    armPollTimer: () => { state.armPollTimerCalls += 1; },
    dropSessions: () => { state.dropSessionsCalls += 1; return 0; },
  };
  // config 用真实 normalizeConfig 产出，形状和线上一致。
  return import('../lib/config.mjs').then(({ loadConfig }) => loadConfig(configPath)).then((config) => {
    runtime.config = config;
    return { runtime, state };
  });
}

test('面板保存不再因 poll 崩溃，并且热更新真的执行完', async () => {
  const { dir, configPath } = await tempConfig({ withFile: true });
  const { runtime, state } = await fakeRuntime(configPath);
  const { call, dispose } = await openRoutes({ configPath, runtime });
  try {
    const res = await call('/dsh-wechat/api/config', {
      body: {
        reply: { private: true, group: 'mention' },
        access: {
          privateMode: 'allowlist', privateIds: [PEER],
          groupMode: 'allowlist', groupIds: [GROUP], blockedUsers: [], blockedGroups: [],
        },
        poll: { enabled: true, intervalMs: 30_000, count: 50 },
        ownerIds: [],
      },
    });
    assert.equal(res.status, 200, `保存应当成功，实际：${JSON.stringify(res.json)}`);
    assert.equal(res.json.ok, true);
    // 崩溃点之后的热更新必须都跑到，而不是只写了磁盘。
    assert.equal(runtime.config.poll.intervalMs, 30_000, 'poll 要落到运行中的配置');
    assert.equal(state.armPollTimerCalls, 1, '间隔变了必须重新 arm 定时器');
    assert.equal(state.hotConfigCalls, 1, 'applyHotConfig 不能被跳过');
    assert.deepEqual(runtime.config.access.privateIds, [PEER]);
    const onDisk = JSON.parse(await readFile(configPath, 'utf8'));
    assert.deepEqual(onDisk.access.privateIds, [PEER]);
  } finally {
    try { await dispose?.(); } catch { /* ok */ }
    await rm(dir, { recursive: true, force: true });
  }
});

test('normalizeConfig 产出 poll（缺失时用默认值）', async () => {
  const { bootstrapConfig, normalizeConfig } = await import('../lib/config.mjs');
  const raw = bootstrapConfig({ token: TOKEN });
  delete raw.poll;
  const cfg = normalizeConfig(raw, 'C:\\t\\c.json');
  assert.equal(cfg.poll.enabled, true);
  assert.equal(cfg.poll.intervalMs, 60_000);
});

test('poll 间隔越界直接拒绝，不会把定时器设成 1ms', async () => {
  const { bootstrapConfig, normalizeConfig } = await import('../lib/config.mjs');
  const raw = bootstrapConfig({ token: TOKEN });
  raw.poll = { enabled: true, intervalMs: 1 };
  assert.throws(() => normalizeConfig(raw, 'C:\\t\\c.json'), /轮询间隔/,
    '配置校验宁可拒绝也不静默夹紧：错误的值应当 400 报出来，而不是悄悄变成 15 秒');
});

test('/threads 把私聊会话和群一起给面板点选', async () => {
  const { dir, configPath } = await tempConfig({ withFile: true });
  const { runtime } = await fakeRuntime(configPath);
  const { call, dispose } = await openRoutes({ configPath, runtime });
  try {
    const res = await call('/dsh-wechat/api/threads', { method: 'GET', body: undefined });
    assert.equal(res.status, 200);
    assert.equal(res.json.ok, true);
    const ids = res.json.items.map((t) => t.id);
    assert.ok(ids.includes(PEER), '私聊会话 ID 必须在列表里');
    assert.ok(ids.includes(GROUP), '群 ID 必须在列表里（没聊过的群也要能加白名单）');
    assert.equal(res.json.items.find((t) => t.id === PEER)?.kind, 'private');
    assert.equal(res.json.items.find((t) => t.id === GROUP)?.kind, 'group');
    assert.equal(res.json.items.find((t) => t.id === PEER)?.name, '大表哥');
    // 群的名称字段是 displayName（不是 name）：漏了它，面板只会显示一串 ID。
    assert.equal(res.json.items.find((t) => t.id === GROUP)?.name, '家人群');
  } finally {
    try { await dispose?.(); } catch { /* ok */ }
    await rm(dir, { recursive: true, force: true });
  }
});

test('/threads 在没连上守护进程时给出提示而不是空列表', async () => {
  const { dir, configPath } = await tempConfig({ withFile: true });
  const { call, dispose } = await openRoutes({ configPath, runtime: null });
  try {
    const res = await call('/dsh-wechat/api/threads', { method: 'GET', body: undefined });
    assert.equal(res.status, 200);
    assert.equal(res.json.ok, false);
    assert.match(res.json.error, /还没连上/);
  } finally {
    try { await dispose?.(); } catch { /* ok */ }
    await rm(dir, { recursive: true, force: true });
  }
});

test('/life/targets 接受微信会话 ID（QQ 数字校验已移除）', async () => {
  const { dir, configPath } = await tempConfig({ withFile: true });
  const { runtime } = await fakeRuntime(configPath);
  const { call, dispose } = await openRoutes({ configPath, runtime });
  try {
    const res = await call('/dsh-wechat/api/life/targets', {
      body: { targets: [
        { kind: 'private', peerId: PEER, enabled: true },
        { kind: 'group', peerId: GROUP, enabled: true },
        { kind: 'private', peerId: '不是 ID!!', enabled: true },
      ] },
    });
    assert.equal(res.status, 200);
    assert.equal(res.json.saved, 2, '两个微信 ID 都要存下，非法的那条丢掉');
    const onDisk = JSON.parse(await readFile(configPath, 'utf8'));
    assert.deepEqual(onDisk.life.proactiveTargets.map((t) => t.peerId), [PEER, GROUP]);
    assert.deepEqual(runtime.config.life.proactiveTargets.map((t) => t.peerId), [PEER, GROUP]);
  } finally {
    try { await dispose?.(); } catch { /* ok */ }
    await rm(dir, { recursive: true, force: true });
  }
});

test('白名单填微信号可以命中；只做精确比对时匹配不上（这正是需要别名解析的原因）', async () => {
  const { allowConversation, bootstrapConfig, normalizeConfig } = await import('../lib/config.mjs');
  const cfg = normalizeConfig(bootstrapConfig({ token: TOKEN }), 'C:\\t\\c.json');
  cfg.access.privateMode = 'allowlist';

  // 事故现场：用户填的是对方现在的微信号，而消息里带的是旧 username。
  cfg.access.privateIds = [ALIAS];
  assert.equal(allowConversation(cfg, 'private', PEER, PEER), false,
    '不做通讯录解析时，微信号和白名单只是两个不相等的字符串');
  // 解析出 [username, 微信号, 备注, 昵称] 之后，填微信号也能命中。
  assert.equal(allowConversation(cfg, 'private', PEER, PEER, [PEER, ALIAS]), true,
    '别名解析之后，白名单里填微信号必须生效');

  cfg.access.privateIds = [PEER];
  assert.equal(allowConversation(cfg, 'private', PEER, PEER), true);

  cfg.access.groupMode = 'allowlist';
  cfg.access.groupIds = [GROUP];
  assert.equal(allowConversation(cfg, 'group', GROUP, PEER), true);
});
